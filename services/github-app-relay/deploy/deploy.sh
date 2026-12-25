#!/usr/bin/env bash
# Idempotent deploy script for services/github-app-relay on the fixed-IP GCP VM.
#
# Builds dist/server.mjs, verifies SHA-256 checksums on the VM, validates the
# Caddyfile, saves .previous backups, installs github-app-relay atomically,
# retires the legacy github-relay unit on cutover, restarts github-app-relay,
# reloads Caddy, checks /healthz locally and over HTTPS, and rolls back
# automatically on failure.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
RELAY_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
REPO_ROOT="$(cd -- "$RELAY_DIR/../.." && pwd -P)"

RELAY_GCP_PROJECT="${RELAY_GCP_PROJECT:-kilocode}"
RELAY_GCP_ZONE="${RELAY_GCP_ZONE:-us-central1-a}"
RELAY_GCP_INSTANCE="${RELAY_GCP_INSTANCE:-github-relay}"
RELAY_HEALTH_ATTEMPTS="${RELAY_HEALTH_ATTEMPTS:-15}"
RELAY_HEALTH_SLEEP_SECONDS="${RELAY_HEALTH_SLEEP_SECONDS:-1}"
RELAY_EXTERNAL_HEALTH_ATTEMPTS="${RELAY_EXTERNAL_HEALTH_ATTEMPTS:-30}"
RELAY_EXTERNAL_HEALTH_SLEEP_SECONDS="${RELAY_EXTERNAL_HEALTH_SLEEP_SECONDS:-2}"
RELAY_SKIP_BUILD="${RELAY_SKIP_BUILD:-false}"
RELAY_SSH_KEY_EXPIRE_AFTER="${RELAY_SSH_KEY_EXPIRE_AFTER:-15m}"
RELAY_SSH_ATTEMPTS="${RELAY_SSH_ATTEMPTS:-4}"
RELAY_SSH_RETRY_SLEEP_SECONDS="${RELAY_SSH_RETRY_SLEEP_SECONDS:-5}"
RELAY_SSH_ATTEMPT_TIMEOUT="${RELAY_SSH_ATTEMPT_TIMEOUT:-180}"
RELAY_SSH_CONNECT_TIMEOUT="${RELAY_SSH_CONNECT_TIMEOUT:-15}"
RELAY_SSH_SERVER_ALIVE_INTERVAL="${RELAY_SSH_SERVER_ALIVE_INTERVAL:-15}"
RELAY_SSH_SERVER_ALIVE_COUNT_MAX="${RELAY_SSH_SERVER_ALIVE_COUNT_MAX:-3}"
RELAY_CURL_CONNECT_TIMEOUT="${RELAY_CURL_CONNECT_TIMEOUT:-15}"
RELAY_OPT_DIR="${RELAY_OPT_DIR:-/opt/github-app-relay}"
RELAY_SYSTEMD_DIR="${RELAY_SYSTEMD_DIR:-/etc/systemd/system}"
RELAY_CADDY_DIR="${RELAY_CADDY_DIR:-/etc/caddy}"

GCLOUD_BIN="${GCLOUD_BIN:-gcloud}"
CURL_BIN="${CURL_BIN:-curl}"
PNPM_BIN="${PNPM_BIN:-pnpm}"
NODE_BIN="${NODE_BIN:-node}"

for var_name in RELAY_HEALTH_ATTEMPTS RELAY_EXTERNAL_HEALTH_ATTEMPTS RELAY_SSH_ATTEMPTS \
  RELAY_SSH_ATTEMPT_TIMEOUT RELAY_SSH_CONNECT_TIMEOUT RELAY_SSH_SERVER_ALIVE_INTERVAL \
  RELAY_SSH_SERVER_ALIVE_COUNT_MAX RELAY_CURL_CONNECT_TIMEOUT; do
  if ! [[ "${!var_name}" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::${var_name} must be a positive integer" >&2
    exit 1
  fi
done
for var_name in RELAY_HEALTH_SLEEP_SECONDS RELAY_EXTERNAL_HEALTH_SLEEP_SECONDS \
  RELAY_SSH_RETRY_SLEEP_SECONDS; do
  if ! [[ "${!var_name}" =~ ^[0-9]+$ ]]; then
    echo "::error::${var_name} must be a non-negative integer" >&2
    exit 1
  fi
done

TMP_DIR="$(mktemp -d)"
cleanup() {
  if [[ -n "$TMP_DIR" && -d "$TMP_DIR" ]]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

# deploy/config.json is the single source of truth for the relay's public origin,
# loopback host, and loopback port. Environment overrides let an operator deploy a
# different endpoint without editing the checked-in defaults.
CONFIG_FILE="$RELAY_DIR/deploy/config.json"
if [[ ! -f "$CONFIG_FILE" ]]; then
  echo "::error::Missing relay configuration file: $CONFIG_FILE" >&2
  exit 1
fi
if ! "$NODE_BIN" - "$CONFIG_FILE" \
  "${RELAY_PUBLIC_URL:-}" "${RELAY_LOOPBACK_HOST:-}" "${RELAY_PORT:-}" <<'NODE' > "$TMP_DIR/config-values"
const fs = require('node:fs');
const net = require('node:net');
const [configPath, publicOverride, hostOverride, portOverride] = process.argv.slice(2);
const fail = message => {
  console.error(`::error::${message}`);
  process.exit(1);
};
let config;
try {
  config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
} catch (error) {
  fail(`Invalid JSON in ${configPath}: ${error.message}`);
}
if (config === null || typeof config !== 'object' || Array.isArray(config)) {
  fail(`${configPath} must contain a JSON object`);
}
const publicRaw = publicOverride || config.publicOrigin;
const loopbackHost = hostOverride || config.loopbackHost;
const portRaw = portOverride || String(config.loopbackPort);
if (typeof publicRaw !== 'string' || publicRaw.length === 0) {
  fail('publicOrigin must be a non-empty URL string');
}
let publicUrl;
try {
  publicUrl = new URL(publicRaw);
} catch {
  fail(`Invalid publicOrigin URL: ${publicRaw}`);
}
if (
  (publicUrl.protocol !== 'https:' && publicUrl.protocol !== 'http:') ||
  publicUrl.username !== '' ||
  publicUrl.password !== '' ||
  publicUrl.search !== '' ||
  publicUrl.hash !== '' ||
  (publicUrl.pathname !== '/' && publicUrl.pathname !== '')
) {
  fail(`publicOrigin must be an http(s) origin without path, query, or credentials: ${publicRaw}`);
}
function isLoopbackHost(host) {
  const family = net.isIP(host);
  if (family === 4) return host.startsWith('127.');
  if (family === 6) return new URL(`http://[${host}]`).hostname === '[::1]';
  return false;
}
if (typeof loopbackHost !== 'string' || !isLoopbackHost(loopbackHost)) {
  fail(`Invalid loopbackHost (must be 127.0.0.0/8 or ::1): ${String(loopbackHost)}`);
}
if (!/^[0-9]+$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535) {
  fail(`Invalid loopbackPort: ${portRaw}`);
}
if (!/^[A-Za-z0-9._~:/[\]-]+$/.test(publicUrl.origin)) {
  fail(`Unsupported characters in publicOrigin: ${publicUrl.origin}`);
}
const dialHost = loopbackHost.includes(':') ? `[${loopbackHost}]` : loopbackHost;
console.log(publicUrl.origin);
console.log(publicUrl.host);
console.log(loopbackHost);
console.log(`${dialHost}:${portRaw}`);
console.log(portRaw);
NODE
then
  exit 1
fi
CONFIG_VALUES=()
while IFS= read -r CONFIG_VALUES_LINE; do
  CONFIG_VALUES+=("$CONFIG_VALUES_LINE")
done < "$TMP_DIR/config-values"
RELAY_PUBLIC_URL="${CONFIG_VALUES[0]}"
RELAY_PUBLIC_HOST="${CONFIG_VALUES[1]}"
RELAY_LOOPBACK_HOST="${CONFIG_VALUES[2]}"
RELAY_LOOPBACK_ADDR="${CONFIG_VALUES[3]}"
RELAY_PORT="${CONFIG_VALUES[4]}"
RELAY_HEALTH_URL="${RELAY_HEALTH_URL:-${RELAY_PUBLIC_URL%/}/healthz}"
RELAY_REFUSAL_URL="${RELAY_REFUSAL_URL:-${RELAY_PUBLIC_URL%/}/sts-github-app/orgs/Other-Org/installation}"

SSH_KEY_ARGS=()
if [[ -n "${RELAY_SSH_KEY_FILE:-}" ]]; then
  SSH_KEY_ARGS=(--ssh-key-file="$RELAY_SSH_KEY_FILE" --ssh-key-expire-after="$RELAY_SSH_KEY_EXPIRE_AFTER")
elif [[ ! -f "${HOME:-}/.ssh/google_compute_engine" ]]; then
  ssh-keygen -t ed25519 -N '' -f "$TMP_DIR/id_ed25519" -q
  SSH_KEY_ARGS=(--ssh-key-file="$TMP_DIR/id_ed25519" --ssh-key-expire-after="$RELAY_SSH_KEY_EXPIRE_AFTER")
fi

# Bound each SSH/SCP attempt by a wall-clock timeout. OpenSSH connect and
# keepalive options do not cover the gcloud API call or IAP ProxyCommand before
# the SSH handshake starts, nor a hung gcloud process. Prefer GNU timeout
# (which also kills the child process group), with a bash watchdog fallback.
run_with_timeout() {
  local timeout_seconds="$1"
  shift
  local timeout_bin=""
  if command -v timeout >/dev/null 2>&1; then
    timeout_bin="timeout"
  elif command -v gtimeout >/dev/null 2>&1; then
    timeout_bin="gtimeout"
  fi
  if [[ -n "$timeout_bin" ]]; then
    "$timeout_bin" --kill-after=5 "${timeout_seconds}s" "$@"
    return $?
  fi

  local timeout_marker
  timeout_marker="$(mktemp "${TMPDIR:-/tmp}/relay-command-timeout.XXXXXX")"
  rm -f "$timeout_marker"
  "$@" &
  local cmd_pid=$!
  (
    exec >/dev/null 2>&1
    watchdog_sleep_pid=""
    trap 'kill "$watchdog_sleep_pid" 2>/dev/null || true; exit 0' TERM
    sleep "$timeout_seconds" &
    watchdog_sleep_pid=$!
    wait "$watchdog_sleep_pid" || exit 0
    : > "$timeout_marker"
    kill -TERM "$cmd_pid" 2>/dev/null || exit 0
    sleep 5 &
    watchdog_sleep_pid=$!
    wait "$watchdog_sleep_pid" || exit 0
    kill -KILL "$cmd_pid" 2>/dev/null || true
  ) &
  local watchdog_pid=$!
  local rc=0
  wait "$cmd_pid" || rc=$?
  kill "$watchdog_pid" 2>/dev/null || true
  wait "$watchdog_pid" 2>/dev/null || true
  local timed_out=false
  if [[ -e "$timeout_marker" ]]; then
    timed_out=true
  fi
  rm -f "$timeout_marker"
  if [[ "$timed_out" == "true" ]]; then
    return 124
  fi
  return "$rc"
}

# Both helpers retry a transient transport/authentication failure. OS Login
# intermittently rejects its own short-lived SSH certificate with "Certificate
# does not contain an authorized principal"; the same key succeeds on the next
# call, and that flake once failed a deploy after the cutover had passed every
# health check. A remote command's own non-zero status is never retried.
gcloud_ssh() {
  local remote_cmd="$1"
  local max_attempts="${2:-$RELAY_SSH_ATTEMPTS}"
  local attempt=1 rc=0
  while :; do
    rc=0
    run_with_timeout "$RELAY_SSH_ATTEMPT_TIMEOUT" "$GCLOUD_BIN" compute ssh "$RELAY_GCP_INSTANCE" \
      --project="$RELAY_GCP_PROJECT" \
      --zone="$RELAY_GCP_ZONE" \
      --tunnel-through-iap \
      --quiet \
      "${SSH_KEY_ARGS[@]}" \
      --command="$remote_cmd" \
      -- -T \
      -o StrictHostKeyChecking=accept-new \
      -o BatchMode=yes \
      -o ConnectTimeout="$RELAY_SSH_CONNECT_TIMEOUT" \
      -o ServerAliveInterval="$RELAY_SSH_SERVER_ALIVE_INTERVAL" \
      -o ServerAliveCountMax="$RELAY_SSH_SERVER_ALIVE_COUNT_MAX" < /dev/null || rc=$?
    if [[ "$rc" -eq 0 ]]; then
      return 0
    fi
    if [[ "$rc" -eq 124 || "$rc" -eq 137 ]]; then
      echo "SSH to ${RELAY_GCP_INSTANCE} timed out after ${RELAY_SSH_ATTEMPT_TIMEOUT}s (exit ${rc}); treating as transport failure." >&2
      rc=255
    fi
    if [[ "$rc" -ne 255 || "$attempt" -ge "$max_attempts" ]]; then
      return "$rc"
    fi
    attempt=$((attempt + 1))
    echo "SSH to ${RELAY_GCP_INSTANCE} failed with exit ${rc}; retrying (attempt ${attempt}/${max_attempts})..." >&2
    sleep "$RELAY_SSH_RETRY_SLEEP_SECONDS"
  done
}

gcloud_scp() {
  local attempt=1 rc=0
  while :; do
    rc=0
    run_with_timeout "$RELAY_SSH_ATTEMPT_TIMEOUT" "$GCLOUD_BIN" compute scp \
      --project="$RELAY_GCP_PROJECT" \
      --zone="$RELAY_GCP_ZONE" \
      --tunnel-through-iap \
      --quiet \
      "${SSH_KEY_ARGS[@]}" \
      --scp-flag=-o --scp-flag=StrictHostKeyChecking=accept-new \
      --scp-flag=-o --scp-flag=BatchMode=yes \
      --scp-flag=-o --scp-flag=ConnectTimeout="$RELAY_SSH_CONNECT_TIMEOUT" \
      --scp-flag=-o --scp-flag=ServerAliveInterval="$RELAY_SSH_SERVER_ALIVE_INTERVAL" \
      --scp-flag=-o --scp-flag=ServerAliveCountMax="$RELAY_SSH_SERVER_ALIVE_COUNT_MAX" \
      "$@" < /dev/null || rc=$?
    if [[ "$rc" -eq 0 ]]; then
      return 0
    fi
    if [[ "$rc" -eq 124 || "$rc" -eq 137 ]]; then
      echo "SCP to ${RELAY_GCP_INSTANCE} timed out after ${RELAY_SSH_ATTEMPT_TIMEOUT}s (exit ${rc})." >&2
    fi
    if [[ "$attempt" -ge "$RELAY_SSH_ATTEMPTS" ]]; then
      return "$rc"
    fi
    attempt=$((attempt + 1))
    echo "SCP to ${RELAY_GCP_INSTANCE} failed with exit ${rc}; retrying (attempt ${attempt}/${RELAY_SSH_ATTEMPTS})..." >&2
    sleep "$RELAY_SSH_RETRY_SLEEP_SECONDS"
  done
}

if [[ "$RELAY_SKIP_BUILD" != "true" ]]; then
  echo "Building services/github-app-relay..."
  (cd "$REPO_ROOT" && "$PNPM_BIN" --filter github-app-relay build)
fi

SERVER_FILE="$RELAY_DIR/dist/server.mjs"
CADDY_TEMPLATE="$RELAY_DIR/deploy/Caddyfile"
UNIT_TEMPLATE="$RELAY_DIR/deploy/github-app-relay.service"
STARTUP_FILE="$RELAY_DIR/deploy/startup.sh"

mkdir -p "$TMP_DIR/artifacts"
CADDY_FILE="$TMP_DIR/artifacts/Caddyfile"
UNIT_FILE="$TMP_DIR/artifacts/github-app-relay.service"

render_template() {
  local template="$1"
  local dest="$2"
  sed \
    -e "s|{\$RELAY_PUBLIC_HOST}|${RELAY_PUBLIC_HOST}|g" \
    -e "s|{\$RELAY_LOOPBACK_ADDR}|${RELAY_LOOPBACK_ADDR}|g" \
    -e "s|{\$RELAY_LOOPBACK_HOST}|${RELAY_LOOPBACK_HOST}|g" \
    -e "s|{\$RELAY_PUBLIC_URL}|${RELAY_PUBLIC_URL}|g" \
    -e "s|{\$RELAY_PORT}|${RELAY_PORT}|g" \
    "$template" > "$dest"
  if grep -q '{\$RELAY_' "$dest"; then
    echo "::error::Unresolved relay placeholder remains in $template" >&2
    exit 1
  fi
}

for template in "$CADDY_TEMPLATE" "$UNIT_TEMPLATE"; do
  if [[ ! -s "$template" ]]; then
    echo "::error::Missing or empty deploy template: $template" >&2
    exit 1
  fi
done
render_template "$CADDY_TEMPLATE" "$CADDY_FILE"
render_template "$UNIT_TEMPLATE" "$UNIT_FILE"
for artifact in "$SERVER_FILE" "$CADDY_FILE" "$UNIT_FILE" "$STARTUP_FILE"; do
  if [[ ! -s "$artifact" ]]; then
    echo "::error::Missing or empty deploy artifact: $artifact" >&2
    exit 1
  fi
done

hash_file() {
  local path="$1"
  local name="$2"
  local digest
  if command -v sha256sum >/dev/null 2>&1; then
    digest="$(sha256sum "$path" | awk '{print $1}')"
  else
    digest="$(shasum -a 256 "$path" | awk '{print $1}')"
  fi
  printf '%s  %s\n' "$digest" "$name"
}

SUMS="$(
  hash_file "$SERVER_FILE" "server.mjs"
  hash_file "$CADDY_FILE" "Caddyfile"
  hash_file "$UNIT_FILE" "github-app-relay.service"
  hash_file "$STARTUP_FILE" "startup.sh"
)"

echo "Deploy artifact SHA-256 checksums:"
printf '%s\n' "$SUMS"

REMOTE_STAGE="github-app-relay-deploy-$(date -u +%Y%m%dT%H%M%SZ)-$$"
cleanup_remote_stage() {
  gcloud_ssh "rm -rf -- \"\$HOME/${REMOTE_STAGE}\"" 1 < /dev/null || true
}
echo "Staging artifacts on ${RELAY_GCP_INSTANCE} (~/${REMOTE_STAGE})..."
gcloud_ssh "rm -rf -- \"\$HOME/${REMOTE_STAGE}\" && mkdir -m 0700 -- \"\$HOME/${REMOTE_STAGE}\"" < /dev/null

scp_rc=0
gcloud_scp \
  "$SERVER_FILE" \
  "$CADDY_FILE" \
  "$UNIT_FILE" \
  "$STARTUP_FILE" \
  "${RELAY_GCP_INSTANCE}:${REMOTE_STAGE}/" || scp_rc=$?
if [[ "$scp_rc" -ne 0 ]]; then
  cleanup_remote_stage
  exit "$scp_rc"
fi

# Both SSH sessions use the same pre-deploy snapshot, including absence of a local unit.
RESTORE_CADDY=$(cat <<'EOF'
restore_caddy() {
  if sudo test -f "$OPT_DIR/Caddyfile.previous"; then
    sudo install -m 0644 "$OPT_DIR/Caddyfile.previous" "$CADDY_DIR/Caddyfile.rollback" || return 1
    sudo mv -f "$CADDY_DIR/Caddyfile.rollback" "$CADDY_DIR/Caddyfile" || return 1
  fi
  if sudo test -f "$OPT_DIR/caddy.service.previous"; then
    sudo install -m 0644 "$OPT_DIR/caddy.service.previous" "$SYSTEMD_DIR/caddy.service" || return 1
  elif sudo test -f "$OPT_DIR/caddy.service.was-absent"; then
    sudo rm -f "$SYSTEMD_DIR/caddy.service" || return 1
  else
    return 1
  fi
  sudo systemctl daemon-reload && sudo systemctl reenable caddy && sudo systemctl restart caddy
}
EOF
)

REMOTE_APPLY_SCRIPT=$(cat <<EOF
set -euo pipefail
STAGE_DIR="\$HOME/${REMOTE_STAGE}"
DEPLOY_ID="${REMOTE_STAGE}"
ATTEMPTS=${RELAY_HEALTH_ATTEMPTS}
SLEEP_SEC=${RELAY_HEALTH_SLEEP_SECONDS}
CURL_CONNECT_TIMEOUT=${RELAY_CURL_CONNECT_TIMEOUT}
OPT_DIR=${RELAY_OPT_DIR}
SYSTEMD_DIR=${RELAY_SYSTEMD_DIR}
CADDY_DIR=${RELAY_CADDY_DIR}
LEGACY_UNIT="\${SYSTEMD_DIR}/github-relay.service"
LEGACY_BACKUP="\${OPT_DIR}/legacy-github-relay.service.backup"
SNAPSHOT_MARKER="\${OPT_DIR}/.deploy-snapshot-id"

preserve_stage=false
cleanup_stage_on_exit() {
  local rc=\$?
  if [[ "\$preserve_stage" == "true" || "\$rc" -eq 255 ]]; then
    return 0
  fi
  rm -rf -- "\$STAGE_DIR"
}
trap cleanup_stage_on_exit EXIT
trap 'preserve_stage=true; exit 255' HUP INT TERM

cleanup_stage() {
  rm -rf -- "\$STAGE_DIR"
}
snapshot_marker_owned() {
  local current=""
  if sudo test -f "\$SNAPSHOT_MARKER"; then
    current="\$(sudo cat "\$SNAPSHOT_MARKER" 2>/dev/null || true)"
  fi
  [[ "\$current" == "\$DEPLOY_ID" ]]
}
cleanup_terminal() {
  cleanup_stage
  if snapshot_marker_owned; then
    sudo rm -f "\$SNAPSHOT_MARKER"
  fi
}

cd "\$STAGE_DIR"
sha256sum --check --strict - <<'SHA256SUMS'
${SUMS}
SHA256SUMS

sudo install -d -m 0755 "\$OPT_DIR"

backup_if_present() {
  local src="\$1"
  local dst="\$2"
  if sudo test -f "\$src"; then
    sudo install -m 0644 "\$src" "\${dst}.tmp"
    sudo mv -f "\${dst}.tmp" "\$dst"
  fi
}

$RESTORE_CADDY

unit_loopback_health_url() {
  local unit="\$1"
  local unit_file="\${SYSTEMD_DIR}/\${unit}.service"
  # Restored units fall back to the relay's built-in loopback defaults, not this deploy's values.
  local host="127.0.0.1"
  local port="8080"
  local value
  if sudo test -f "\$unit_file"; then
    value="\$(sudo sed -n 's/^Environment="\{0,1\}RELAY_LOOPBACK_HOST=\([^"]*\)"\{0,1\}\$/\1/p' "\$unit_file" | tail -n1)"
    if [[ -n "\$value" ]]; then host="\$value"; fi
    value="\$(sudo sed -n 's/^Environment="\{0,1\}RELAY_PORT=\([0-9][0-9]*\)"\{0,1\}\$/\1/p' "\$unit_file" | tail -n1)"
    if [[ -n "\$value" ]]; then port="\$value"; fi
  fi
  if [[ "\$host" == *:* ]]; then host="[\$host]"; fi
  printf 'http://%s:%s/healthz' "\$host" "\$port"
}

check_loopback_health() {
  local unit="\$1"
  local health_url
  local attempt body
  health_url="\$(unit_loopback_health_url "\$unit")"
  for attempt in \$(seq 1 "\$ATTEMPTS"); do
    if sudo systemctl is-active --quiet "\$unit" && sudo systemctl is-active --quiet caddy; then
      body="\$(curl -fsS --connect-timeout "\$CURL_CONNECT_TIMEOUT" --max-time 3 "\$health_url" 2>/dev/null || true)"
      if [[ "\$body" == "ok" ]]; then
        return 0
      fi
    fi
    if [[ "\$attempt" -lt "\$ATTEMPTS" ]]; then
      sleep "\$SLEEP_SEC"
    fi
  done
  return 1
}

rollback() {
  echo "Deploy verification failed on VM; rolling back..." >&2
  sudo journalctl -u github-app-relay -n 25 --no-pager >&2 || true
  restore_caddy || echo "::error::Failed to restore Caddy." >&2
  if sudo test -f "\${OPT_DIR}/server.mjs.previous" && sudo test -f "\${OPT_DIR}/github-app-relay.service.previous"; then
    sudo install -m 0644 "\${OPT_DIR}/server.mjs.previous" "\${OPT_DIR}/server.mjs.rollback"
    sudo mv -f "\${OPT_DIR}/server.mjs.rollback" "\${OPT_DIR}/server.mjs"
    sudo install -m 0644 "\${OPT_DIR}/github-app-relay.service.previous" "\${SYSTEMD_DIR}/github-app-relay.service.rollback"
    sudo mv -f "\${SYSTEMD_DIR}/github-app-relay.service.rollback" "\${SYSTEMD_DIR}/github-app-relay.service"
    sudo systemctl daemon-reload || true
    sudo systemctl restart github-app-relay || true
    if check_loopback_health github-app-relay; then
      echo "Rollback succeeded: previous github-app-relay is healthy on \$(unit_loopback_health_url github-app-relay)." >&2
    else
      echo "::error::Rollback completed but github-app-relay loopback /healthz is still unhealthy." >&2
    fi
  elif sudo test -f "\$LEGACY_BACKUP"; then
    sudo systemctl disable --now github-app-relay || true
    sudo rm -f "\${SYSTEMD_DIR}/github-app-relay.service" "\${OPT_DIR}/server.mjs"
    sudo install -m 0644 "\$LEGACY_BACKUP" "\${LEGACY_UNIT}.rollback"
    sudo mv -f "\${LEGACY_UNIT}.rollback" "\$LEGACY_UNIT"
    sudo systemctl daemon-reload || true
    sudo systemctl enable --now github-relay || true
    if check_loopback_health github-relay; then
      echo "Cutover rollback succeeded: legacy github-relay restored on \$(unit_loopback_health_url github-relay)." >&2
    else
      echo "::error::Cutover rollback completed but legacy github-relay loopback /healthz is still unhealthy." >&2
    fi
  fi
}

install_atomic() {
  local src="\$1"
  local dst="\$2"
  sudo install -m 0644 "\$src" "\${dst}.new"
  sudo mv -f "\${dst}.new" "\$dst"
}

caddy_unit="\${SYSTEMD_DIR}/caddy.service"
caddy_backup="\${OPT_DIR}/caddy.service.previous"
absent="\${OPT_DIR}/caddy.service.was-absent"
snapshot_id=""
if sudo test -f "\$SNAPSHOT_MARKER"; then
  snapshot_id="\$(sudo cat "\$SNAPSHOT_MARKER" 2>/dev/null || true)"
fi
resumed_snapshot=false
if [[ "\$snapshot_id" == "\$DEPLOY_ID" ]]; then
  resumed_snapshot=true
fi
# Only capture pre-deploy rollback backups once per deploy. A retry after a
# mid-apply disconnect must keep the original snapshot instead of backing up
# artifacts from the interrupted attempt.
if [[ "\$resumed_snapshot" != "true" ]]; then
  if sudo test -f "\$caddy_unit"; then
    backup_if_present "\$caddy_unit" "\$caddy_backup"
    sudo rm -f "\$absent"
  else
    sudo rm -f "\$caddy_backup"
    sudo touch "\$absent"
  fi
  backup_if_present "\${CADDY_DIR}/Caddyfile" "\${OPT_DIR}/Caddyfile.previous"
  backup_if_present "\${OPT_DIR}/server.mjs" "\${OPT_DIR}/server.mjs.previous"
  backup_if_present "\${SYSTEMD_DIR}/github-app-relay.service" "\${OPT_DIR}/github-app-relay.service.previous"
  if sudo test -f "\$LEGACY_UNIT"; then
    backup_if_present "\$LEGACY_UNIT" "\$LEGACY_BACKUP"
  fi
  printf '%s\n' "\$DEPLOY_ID" | sudo tee "\$SNAPSHOT_MARKER" >/dev/null
fi
if ! sudo bash startup.sh --prepare-caddy || ! caddy validate --config Caddyfile --adapter caddyfile >/dev/null; then
  if [[ "\$resumed_snapshot" == "true" ]] && snapshot_marker_owned; then
    set +e
    rollback
    set -e
  else
    restore_caddy || echo "::error::Failed to restore Caddy." >&2
  fi
  cleanup_terminal
  exit 1
fi

# Reload cannot apply unit settings, replace the binary or evict a cached leaf.
caddy_action=restart
if sudo cmp -s "\$caddy_unit" "\$caddy_backup" &&
  sudo cmp -s Caddyfile "\${OPT_DIR}/Caddyfile.previous" &&
  pid="\$(systemctl show -p MainPID --value caddy)" &&
  sudo test "/proc/\$pid/exe" -ef /usr/local/bin/caddy; then
  caddy_action=reload
fi

if ! {
  install_atomic Caddyfile "\${CADDY_DIR}/Caddyfile" &&
  install_atomic github-app-relay.service "\${SYSTEMD_DIR}/github-app-relay.service" &&
  install_atomic server.mjs "\${OPT_DIR}/server.mjs" &&
  sudo systemctl daemon-reload &&
  (if sudo test -f "\$LEGACY_UNIT"; then sudo systemctl disable --now github-relay; fi) &&
  sudo systemctl enable github-app-relay &&
  sudo systemctl restart github-app-relay &&
  ([[ "\$caddy_action" == reload ]] && sudo systemctl reload caddy || sudo systemctl restart caddy) &&
  check_loopback_health github-app-relay
}; then
  set +e
  rollback
  set -e
  cleanup_terminal
  exit 1
fi

echo "Loopback health check passed on ${RELAY_GCP_INSTANCE}."
EOF
)

REMOTE_ROLLBACK_SCRIPT=$(cat <<EOF
set -euo pipefail
STAGE_DIR="\$HOME/${REMOTE_STAGE}"
DEPLOY_ID="${REMOTE_STAGE}"
ATTEMPTS=${RELAY_HEALTH_ATTEMPTS}
SLEEP_SEC=${RELAY_HEALTH_SLEEP_SECONDS}
CURL_CONNECT_TIMEOUT=${RELAY_CURL_CONNECT_TIMEOUT}
OPT_DIR=${RELAY_OPT_DIR}
SYSTEMD_DIR=${RELAY_SYSTEMD_DIR}
CADDY_DIR=${RELAY_CADDY_DIR}
LEGACY_UNIT="\${SYSTEMD_DIR}/github-relay.service"
LEGACY_BACKUP="\${OPT_DIR}/legacy-github-relay.service.backup"
SNAPSHOT_MARKER="\${OPT_DIR}/.deploy-snapshot-id"

preserve_stage=false
cleanup_stage_on_exit() {
  local rc=\$?
  if [[ "\$preserve_stage" == "true" || "\$rc" -eq 255 ]]; then
    return 0
  fi
  rm -rf -- "\$STAGE_DIR"
}
trap cleanup_stage_on_exit EXIT
trap 'preserve_stage=true; exit 255' HUP INT TERM

snapshot_marker_owned() {
  local current=""
  if sudo test -f "\$SNAPSHOT_MARKER"; then
    current="\$(sudo cat "\$SNAPSHOT_MARKER" 2>/dev/null || true)"
  fi
  [[ "\$current" == "\$DEPLOY_ID" ]]
}
cleanup_rollback() {
  rm -rf -- "\$STAGE_DIR"
  if snapshot_marker_owned; then
    sudo rm -f "\$SNAPSHOT_MARKER"
  fi
}

$RESTORE_CADDY

unit_loopback_health_url() {
  local unit="\$1"
  local unit_file="\${SYSTEMD_DIR}/\${unit}.service"
  # Restored units fall back to the relay's built-in loopback defaults, not this deploy's values.
  local host="127.0.0.1"
  local port="8080"
  local value
  if sudo test -f "\$unit_file"; then
    value="\$(sudo sed -n 's/^Environment="\{0,1\}RELAY_LOOPBACK_HOST=\([^"]*\)"\{0,1\}\$/\1/p' "\$unit_file" | tail -n1)"
    if [[ -n "\$value" ]]; then host="\$value"; fi
    value="\$(sudo sed -n 's/^Environment="\{0,1\}RELAY_PORT=\([0-9][0-9]*\)"\{0,1\}\$/\1/p' "\$unit_file" | tail -n1)"
    if [[ -n "\$value" ]]; then port="\$value"; fi
  fi
  if [[ "\$host" == *:* ]]; then host="[\$host]"; fi
  printf 'http://%s:%s/healthz' "\$host" "\$port"
}

snapshot_id=""
if sudo test -f "\$SNAPSHOT_MARKER"; then
  snapshot_id="\$(sudo cat "\$SNAPSHOT_MARKER" 2>/dev/null || true)"
fi
if [[ "\$snapshot_id" != "\$DEPLOY_ID" ]]; then
  echo "No matching deploy snapshot (\$DEPLOY_ID) on VM; skipping rollback." >&2
  rm -rf -- "\$STAGE_DIR"
  exit 0
fi

restore_caddy || echo "::error::Failed to restore Caddy." >&2
if sudo test -f "\${OPT_DIR}/server.mjs.previous" && sudo test -f "\${OPT_DIR}/github-app-relay.service.previous"; then
  sudo install -m 0644 "\${OPT_DIR}/server.mjs.previous" "\${OPT_DIR}/server.mjs.rollback"
  sudo mv -f "\${OPT_DIR}/server.mjs.rollback" "\${OPT_DIR}/server.mjs"
  sudo install -m 0644 "\${OPT_DIR}/github-app-relay.service.previous" "\${SYSTEMD_DIR}/github-app-relay.service.rollback"
  sudo mv -f "\${SYSTEMD_DIR}/github-app-relay.service.rollback" "\${SYSTEMD_DIR}/github-app-relay.service"
  sudo systemctl daemon-reload
  sudo systemctl restart github-app-relay
  target_unit=github-app-relay
elif sudo test -f "\$LEGACY_BACKUP"; then
  sudo systemctl disable --now github-app-relay || true
  sudo rm -f "\${SYSTEMD_DIR}/github-app-relay.service" "\${OPT_DIR}/server.mjs"
  sudo install -m 0644 "\$LEGACY_BACKUP" "\${LEGACY_UNIT}.rollback"
  sudo mv -f "\${LEGACY_UNIT}.rollback" "\$LEGACY_UNIT"
  sudo systemctl daemon-reload
  sudo systemctl enable --now github-relay
  target_unit=github-relay
else
  echo "::error::No previous artifact or legacy unit found to roll back to." >&2
  cleanup_rollback
  exit 1
fi
health_url="\$(unit_loopback_health_url "\$target_unit")"
for attempt in \$(seq 1 "\$ATTEMPTS"); do
  body="\$(curl -fsS --connect-timeout "\$CURL_CONNECT_TIMEOUT" --max-time 3 "\$health_url" 2>/dev/null || true)"
  if [[ "\$body" == "ok" ]] && sudo systemctl is-active --quiet "\$target_unit"; then
    echo "External-check rollback restored healthy loopback /healthz (\$target_unit)." >&2
    cleanup_rollback
    exit 0
  fi
  if [[ "\$attempt" -lt "\$ATTEMPTS" ]]; then
    sleep "\$SLEEP_SEC"
  fi
done
echo "::error::External-check rollback did not restore loopback /healthz." >&2
cleanup_rollback
exit 1
EOF
)

REMOTE_FINALIZE_LEGACY_SCRIPT=$(cat <<EOF
set -euo pipefail
STAGE_DIR="\$HOME/${REMOTE_STAGE}"
DEPLOY_ID="${REMOTE_STAGE}"
OPT_DIR=${RELAY_OPT_DIR}
LEGACY_UNIT="${RELAY_SYSTEMD_DIR}/github-relay.service"
LEGACY_BACKUP="${RELAY_OPT_DIR}/legacy-github-relay.service.backup"
SNAPSHOT_MARKER="\${OPT_DIR}/.deploy-snapshot-id"
trap 'rm -rf -- "\$STAGE_DIR"' EXIT

snapshot_marker_owned() {
  local current=""
  if sudo test -f "\$SNAPSHOT_MARKER"; then
    current="\$(sudo cat "\$SNAPSHOT_MARKER" 2>/dev/null || true)"
  fi
  [[ "\$current" == "\$DEPLOY_ID" ]]
}

if ! snapshot_marker_owned; then
  echo "Deploy snapshot marker no longer matches (\$DEPLOY_ID); skipping legacy unit cleanup." >&2
  rm -rf -- "\$STAGE_DIR"
  exit 0
fi

removed=false
if sudo test -f "\$LEGACY_UNIT"; then
  sudo systemctl disable --now github-relay >/dev/null 2>&1 || true
  sudo rm -f "\$LEGACY_UNIT"
  removed=true
fi
if sudo test -f "\$LEGACY_BACKUP"; then
  sudo rm -f "\$LEGACY_BACKUP"
fi
if [[ "\$removed" == "true" ]]; then
  sudo systemctl daemon-reload
  echo "Removed retired legacy github-relay.service unit."
fi
if snapshot_marker_owned; then
  sudo rm -f "\$SNAPSHOT_MARKER"
fi
rm -rf -- "\$STAGE_DIR"
EOF
)

echo "Installing and verifying on ${RELAY_GCP_INSTANCE}..."
apply_rc=0
gcloud_ssh "$REMOTE_APPLY_SCRIPT" < /dev/null || apply_rc=$?
if [[ "$apply_rc" -eq 255 ]]; then
  echo "::error::SSH transport failed during apply on ${RELAY_GCP_INSTANCE} (exit 255); attempting guarded rollback..." >&2
  gcloud_ssh "$REMOTE_ROLLBACK_SCRIPT" < /dev/null || true
  cleanup_remote_stage
  exit 1
fi
if [[ "$apply_rc" -ne 0 ]]; then
  cleanup_remote_stage
  exit "$apply_rc"
fi

echo "Checking external HTTPS health (${RELAY_HEALTH_URL}) and refusal (${RELAY_REFUSAL_URL})..."
external_ok=false
for attempt in $(seq 1 "$RELAY_EXTERNAL_HEALTH_ATTEMPTS"); do
  health_body="$("$CURL_BIN" -fsS --connect-timeout "$RELAY_CURL_CONNECT_TIMEOUT" --tlsv1.3 --max-time 10 "$RELAY_HEALTH_URL" 2>/dev/null || true)"
  refusal_code="$("$CURL_BIN" -sS --connect-timeout "$RELAY_CURL_CONNECT_TIMEOUT" --tlsv1.3 --max-time 10 -o /dev/null -w '%{http_code}' "$RELAY_REFUSAL_URL" 2>/dev/null || true)"
  if [[ "$health_body" == "ok" && "$refusal_code" == "403" ]]; then
    external_ok=true
    break
  fi
  if [[ "$attempt" -lt "$RELAY_EXTERNAL_HEALTH_ATTEMPTS" ]]; then
    sleep "$RELAY_EXTERNAL_HEALTH_SLEEP_SECONDS"
  fi
done

if [[ "$external_ok" != "true" ]]; then
  echo "::error::External verification failed (healthz='${health_body:-}', refusal_code='${refusal_code:-}'); rolling back..." >&2
  gcloud_ssh "$REMOTE_ROLLBACK_SCRIPT" < /dev/null || true
  cleanup_remote_stage
  exit 1
fi

# Only remove the retired legacy github-relay unit after external HTTPS is verified.
if ! gcloud_ssh "$REMOTE_FINALIZE_LEGACY_SCRIPT" < /dev/null; then
  cleanup_remote_stage
  exit 1
fi

echo "GitHub App relay deployed and verified: /healthz=ok, unlisted path=403."
