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

# startup.sh must remain self-contained for GCP instance metadata boot, so its
# Node.js pins are duplicated from .nvmrc and the shared tarball checksums.
# Fail closed before building or contacting the VM if any pin drifts.
NVMrc_FILE="$REPO_ROOT/.nvmrc"
CHECKSUMS_FILE="$REPO_ROOT/.github/actions/pnpm-store/node-cache/checksums.json"
STARTUP_FILE="$RELAY_DIR/deploy/startup.sh"
RELAY_PACKAGE_FILE="$RELAY_DIR/package.json"
if ! "$NODE_BIN" - "$NVMrc_FILE" "$CHECKSUMS_FILE" "$STARTUP_FILE" "$RELAY_PACKAGE_FILE" <<'NODE'
const fs = require('node:fs');
const [nvmrcPath, checksumsPath, startupPath, packagePath] = process.argv.slice(2);
const fail = message => {
  console.error(`::error::${message}`);
  process.exit(1);
};
const readRequired = (path, label) => {
  try {
    return fs.readFileSync(path, 'utf8');
  } catch (error) {
    fail(`Unable to read ${label} (${path}): ${error.message}`);
  }
};
const nodeVersion = readRequired(nvmrcPath, '.nvmrc').trim();
if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(nodeVersion)) {
  fail(`.nvmrc must contain a strict X.Y.Z Node.js version, got: ${JSON.stringify(nodeVersion)}`);
}
let checksums;
try {
  checksums = JSON.parse(readRequired(checksumsPath, 'node-cache checksums.json'));
} catch (error) {
  fail(`Invalid JSON in ${checksumsPath}: ${error.message}`);
}
if (checksums === null || typeof checksums !== 'object' || Array.isArray(checksums)) {
  fail(`${checksumsPath} must contain a JSON object`);
}
const expectedTarball = `node-v${nodeVersion}-linux-x64.tar.xz`;
const expectedSha256 = checksums[expectedTarball];
if (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha256)) {
  fail(`${checksumsPath} must contain a lowercase 64-hex SHA-256 for ${expectedTarball}`);
}
const startupLines = readRequired(startupPath, 'startup.sh').split(/\r?\n/);
const readAssignment = (name, expand, version) => {
  const candidates = startupLines.filter(line =>
    new RegExp(`^\\s*(?:export\\s+)?${name}(?:=|\\s)`).test(line)
  );
  if (candidates.length !== 1) {
    fail(`startup.sh must contain exactly one ${name} assignment (found ${candidates.length})`);
  }
  const match = candidates[0].match(new RegExp(`^\\s*(?:export\\s+)?${name}=(.*)$`));
  if (!match) {
    fail(`startup.sh ${name} assignment is malformed: ${candidates[0]}`);
  }
  let raw = match[1].trim();
  if (raw.length === 0) {
    fail(`startup.sh ${name} must not be empty`);
  }
  const expandVersion = value => {
    const expanded = value
      .replace(/\$\{NODE_VERSION\}/g, version)
      .replace(/\$NODE_VERSION(?![A-Za-z0-9_])/g, version);
    if (expanded.includes('$')) {
      fail(`startup.sh ${name} contains an unsupported or unexpanded variable reference`);
    }
    return expanded;
  };
  if (raw.startsWith("'") || raw.startsWith('"')) {
    const quote = raw[0];
    if (raw.length < 2 || !raw.endsWith(quote)) {
      fail(`startup.sh ${name} has unterminated quoting`);
    }
    raw = raw.slice(1, -1);
    if (quote === "'") {
      if (raw.includes('$')) {
        fail(`startup.sh ${name} must not single-quote an unexpanded shell variable reference`);
      }
      return raw;
    }
  } else if (raw.includes('$') && !expand) {
    fail(`startup.sh ${name} must be a literal value`);
  }
  return expand ? expandVersion(raw) : raw;
};
const startupVersion = readAssignment('NODE_VERSION', false, nodeVersion);
if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(startupVersion)) {
  fail(`startup.sh NODE_VERSION must be a strict X.Y.Z version, got: ${JSON.stringify(startupVersion)}`);
}
if (startupVersion !== nodeVersion) {
  fail(`startup.sh NODE_VERSION (${startupVersion}) does not match .nvmrc (${nodeVersion})`);
}
const startupSha256 = readAssignment('NODE_SHA256', false, nodeVersion);
if (!/^[0-9a-f]{64}$/.test(startupSha256)) {
  fail(`startup.sh NODE_SHA256 must be a lowercase 64-hex SHA-256, got: ${JSON.stringify(startupSha256)}`);
}
if (startupSha256 !== expectedSha256) {
  fail(`startup.sh NODE_SHA256 (${startupSha256}) does not match checksums.json for ${expectedTarball}`);
}
const startupTarball = readAssignment('NODE_TARBALL', true, startupVersion);
if (startupTarball !== expectedTarball) {
  fail(`startup.sh NODE_TARBALL (${startupTarball}) does not match ${expectedTarball}`);
}
let relayPackage;
try {
  relayPackage = JSON.parse(readRequired(packagePath, 'services/github-app-relay/package.json'));
} catch (error) {
  fail(`Invalid JSON in ${packagePath}: ${error.message}`);
}
if (
  relayPackage === null ||
  typeof relayPackage !== 'object' ||
  Array.isArray(relayPackage) ||
  relayPackage.scripts === null ||
  typeof relayPackage.scripts !== 'object' ||
  typeof relayPackage.scripts.build !== 'string'
) {
  fail('services/github-app-relay/package.json must define a string scripts.build');
}
const targetFlags = [...relayPackage.scripts.build.matchAll(/(?:^|\s)--target=(\S+)/g)].map(
  match => match[1]
);
if (targetFlags.length !== 1) {
  fail(
    `services/github-app-relay/package.json scripts.build must contain exactly one --target flag (found ${targetFlags.length})`
  );
}
const expectedMajor = nodeVersion.split('.')[0];
if (targetFlags[0] !== `node${expectedMajor}`) {
  fail(
    `services/github-app-relay/package.json scripts.build --target=${targetFlags[0]} does not match .nvmrc major node${expectedMajor}`
  );
}
NODE
then
  exit 1
fi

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
ARCHIVE_NAME="${REMOTE_STAGE}.tar.gz"
ARCHIVE_FILE="$TMP_DIR/${ARCHIVE_NAME}"
cleanup_remote_stage() {
  gcloud_ssh "sudo rm -rf -- \"\$HOME/${REMOTE_STAGE}\" \"\$HOME/${ARCHIVE_NAME}\"" 1 < /dev/null || true
}
mkdir -p "$TMP_DIR/package"
cp "$SERVER_FILE" "$TMP_DIR/package/server.mjs"
cp "$CADDY_FILE" "$TMP_DIR/package/Caddyfile"
cp "$UNIT_FILE" "$TMP_DIR/package/github-app-relay.service"
cp "$STARTUP_FILE" "$TMP_DIR/package/startup.sh"
tar -czf "$ARCHIVE_FILE" -C "$TMP_DIR/package" \
  server.mjs Caddyfile github-app-relay.service startup.sh
chmod 0600 "$ARCHIVE_FILE"

echo "Copying deployment archive to ${RELAY_GCP_INSTANCE} (~/${ARCHIVE_NAME})..."
scp_rc=0
gcloud_scp "$ARCHIVE_FILE" "${RELAY_GCP_INSTANCE}:" || scp_rc=$?
if [[ "$scp_rc" -ne 0 ]]; then
  cleanup_remote_stage
  exit "$scp_rc"
fi

# Both SSH sessions use the same pre-deploy snapshot, including absence of a local unit.
REMOTE_ROLLBACK_HELPERS=$(cat <<'EOF'
restore_caddy() {
  if sudo test -f "$OPT_DIR/Caddyfile.previous"; then
    sudo install -m 0644 "$OPT_DIR/Caddyfile.previous" "$CADDY_DIR/Caddyfile.rollback" || return 1
    sudo mv -f "$CADDY_DIR/Caddyfile.rollback" "$CADDY_DIR/Caddyfile" || return 1
  elif sudo test -f "$OPT_DIR/Caddyfile.was-absent"; then
    sudo rm -f "$CADDY_DIR/Caddyfile" || return 1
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

unit_loopback_health_url() {
  local unit="$1"
  local unit_file="${SYSTEMD_DIR}/${unit}.service"
  # Restored units fall back to the relay's built-in loopback defaults, not this deploy's values.
  local host="127.0.0.1"
  local port="8080"
  local value
  if sudo test -f "$unit_file"; then
    value="$(sudo sed -n 's/^Environment="\{0,1\}RELAY_LOOPBACK_HOST=\([^"]*\)"\{0,1\}$/\1/p' "$unit_file" | tail -n1)"
    if [[ -n "$value" ]]; then host="$value"; fi
    value="$(sudo sed -n 's/^Environment="\{0,1\}RELAY_PORT=\([0-9][0-9]*\)"\{0,1\}$/\1/p' "$unit_file" | tail -n1)"
    if [[ -n "$value" ]]; then port="$value"; fi
  fi
  if [[ "$host" == *:* ]]; then host="[$host]"; fi
  printf 'http://%s:%s/healthz' "$host" "$port"
}

check_loopback_health() {
  local unit="$1"
  local health_url
  local attempt body
  health_url="$(unit_loopback_health_url "$unit")"
  for attempt in $(seq 1 "$ATTEMPTS"); do
    if sudo systemctl is-active --quiet "$unit" && sudo systemctl is-active --quiet caddy; then
      body="$(curl -fsS --connect-timeout "$CURL_CONNECT_TIMEOUT" --max-time 3 "$health_url" 2>/dev/null || true)"
      if [[ "$body" == "ok" ]]; then
        return 0
      fi
    fi
    if [[ "$attempt" -lt "$ATTEMPTS" ]]; then
      sleep "$SLEEP_SEC"
    fi
  done
  return 1
}

rollback_relay() {
  ROLLBACK_TARGET=""
  ROLLBACK_KIND=""
  if ! restore_caddy; then
    echo "::error::Failed to restore Caddy." >&2
  fi
  if sudo test -f "${OPT_DIR}/server.mjs.previous" && sudo test -f "${OPT_DIR}/github-app-relay.service.previous"; then
    ROLLBACK_TARGET="github-app-relay"
    ROLLBACK_KIND="github-app-relay"
    if ! {
      sudo install -m 0644 "${OPT_DIR}/server.mjs.previous" "${OPT_DIR}/server.mjs.rollback" &&
      sudo mv -f "${OPT_DIR}/server.mjs.rollback" "${OPT_DIR}/server.mjs" &&
      sudo install -m 0644 "${OPT_DIR}/github-app-relay.service.previous" "${SYSTEMD_DIR}/github-app-relay.service.rollback" &&
      sudo mv -f "${SYSTEMD_DIR}/github-app-relay.service.rollback" "${SYSTEMD_DIR}/github-app-relay.service"
    }; then
      echo "::error::Failed to restore previous github-app-relay artifacts." >&2
      return 1
    fi
    sudo systemctl daemon-reload || true
    sudo systemctl restart github-app-relay || true
  elif sudo test -f "$LEGACY_BACKUP"; then
    ROLLBACK_TARGET="github-relay"
    ROLLBACK_KIND="legacy"
    sudo systemctl disable --now github-app-relay || true
    sudo rm -f "${SYSTEMD_DIR}/github-app-relay.service" "${OPT_DIR}/server.mjs" || true
    if ! {
      sudo install -m 0644 "$LEGACY_BACKUP" "${LEGACY_UNIT}.rollback" &&
      sudo mv -f "${LEGACY_UNIT}.rollback" "$LEGACY_UNIT"
    }; then
      echo "::error::Failed to restore legacy github-relay unit." >&2
      return 1
    fi
    sudo systemctl daemon-reload || true
    sudo systemctl enable --now github-relay || true
  elif sudo test -f "${OPT_DIR}/server.mjs.was-absent" && sudo test -f "${OPT_DIR}/github-app-relay.service.was-absent"; then
    ROLLBACK_KIND="absent"
    sudo systemctl disable --now github-app-relay || true
    sudo rm -f "${SYSTEMD_DIR}/github-app-relay.service" "${OPT_DIR}/server.mjs" || true
    sudo systemctl daemon-reload || true
    return 0
  else
    return 1
  fi
  check_loopback_health "$ROLLBACK_TARGET"
}
EOF
)

REMOTE_COMMON_PREAMBLE=$(cat <<EOF
STAGE_DIR="\$1"
STAGE_ARCHIVE="\$2"
DEPLOY_ID="${REMOTE_STAGE}"
OPT_DIR="\$3"
SYSTEMD_DIR="\$4"
CADDY_DIR="\$5"
ATTEMPTS="\$6"
SLEEP_SEC="\$7"
CURL_CONNECT_TIMEOUT="\$8"
LEGACY_UNIT="\${SYSTEMD_DIR}/github-relay.service"
LEGACY_BACKUP="\${OPT_DIR}/legacy-github-relay.service.backup"
SNAPSHOT_MARKER="\${OPT_DIR}/.deploy-snapshot-id"

cleanup_stage() {
  rm -rf -- "\$STAGE_DIR" "\$STAGE_ARCHIVE"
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
EOF
)

REMOTE_PRESERVE_STAGE_TRAP=$(cat <<'EOF'
preserve_stage=false
cleanup_stage_on_exit() {
  local rc=$?
  if [[ "$preserve_stage" == "true" || "$rc" -eq 255 ]]; then
    return 0
  fi
  rm -rf -- "$STAGE_DIR" "$STAGE_ARCHIVE"
}
trap cleanup_stage_on_exit EXIT
trap 'preserve_stage=true; exit 255' HUP INT TERM
EOF
)

REMOTE_APPLY_SCRIPT=$(cat <<EOF
set -euo pipefail
remote_user="\$(id -un)"
outer_home="\$HOME"
outer_stage_dir="\$outer_home/${REMOTE_STAGE}"
outer_stage_archive="\$outer_home/${ARCHIVE_NAME}"
sudo install -d -m 0755 "${RELAY_OPT_DIR}"
locked_script="\$(mktemp "\${TMPDIR:-/tmp}/github-app-relay-locked.XXXXXX")"
trap 'rm -f -- "\$locked_script"' EXIT
cat > "\$locked_script" <<'DEPLOY_LOCKED'
set -euo pipefail
$REMOTE_COMMON_PREAMBLE
$REMOTE_PRESERVE_STAGE_TRAP

rm -rf -- "\$STAGE_DIR"
mkdir -m 0700 -- "\$STAGE_DIR"
tar --no-same-owner -xzf "\$STAGE_ARCHIVE" -C "\$STAGE_DIR"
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

$REMOTE_ROLLBACK_HELPERS

rollback() {
  echo "Deploy verification failed on VM; rolling back..." >&2
  sudo journalctl -u github-app-relay -n 25 --no-pager >&2 || true
  if rollback_relay; then
    if [[ "\$ROLLBACK_KIND" == "legacy" ]]; then
      echo "Cutover rollback succeeded: legacy github-relay restored on \$(unit_loopback_health_url github-relay)." >&2
    elif [[ "\$ROLLBACK_KIND" == "absent" ]]; then
      echo "Rollback succeeded: removed first-deploy github-app-relay artifacts." >&2
    else
      echo "Rollback succeeded: previous github-app-relay is healthy on \$(unit_loopback_health_url github-app-relay)." >&2
    fi
  elif [[ "\$ROLLBACK_KIND" == "legacy" ]]; then
    echo "::error::Cutover rollback failed: legacy github-relay could not be restored or its loopback /healthz is unhealthy." >&2
  elif [[ "\$ROLLBACK_KIND" == "github-app-relay" ]]; then
    echo "::error::Rollback failed: previous github-app-relay could not be restored or its loopback /healthz is unhealthy." >&2
  else
    echo "::error::No previous artifact or legacy unit found to roll back to." >&2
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
caddyfile_backup="\${OPT_DIR}/Caddyfile.previous"
caddyfile_absent="\${OPT_DIR}/Caddyfile.was-absent"
server_backup="\${OPT_DIR}/server.mjs.previous"
server_absent="\${OPT_DIR}/server.mjs.was-absent"
relay_unit_backup="\${OPT_DIR}/github-app-relay.service.previous"
relay_unit_absent="\${OPT_DIR}/github-app-relay.service.was-absent"
snapshot_adoption="\${OPT_DIR}/.deploy-snapshot-legacy-adoption"
write_snapshot_marker() {
  printf '%s\n' "\$DEPLOY_ID" | sudo tee "\${SNAPSHOT_MARKER}.tmp" >/dev/null
  sudo mv -f "\${SNAPSHOT_MARKER}.tmp" "\$SNAPSHOT_MARKER"
}
write_snapshot_adoption_intent() {
  printf '%s\n%s\n%s\n' "\$snapshot_id" "\$1" "\$2" | sudo tee "\${snapshot_adoption}.tmp" >/dev/null
  sudo mv -f "\${snapshot_adoption}.tmp" "\$snapshot_adoption"
}
snapshot_marker_present=false
snapshot_id=""
if sudo test -f "\$SNAPSHOT_MARKER"; then
  snapshot_marker_present=true
  snapshot_id="\$(sudo cat "\$SNAPSHOT_MARKER" 2>/dev/null || true)"
fi
resumed_snapshot=false
if [[ "\$snapshot_id" == "\$DEPLOY_ID" ]]; then
  resumed_snapshot=true
elif [[ "\$snapshot_marker_present" == "true" ]]; then
  # A marker from a different deploy (including an empty or truncated marker
  # left by a crash) means live files may be half-applied. Only adopt the
  # snapshot after confirming it contains a complete, self-consistent rollback
  # backup set; never overwrite known-good backups with half-applied artifacts.
  caddy_prev=false
  caddy_absent=false
  sudo test -f "\$caddy_backup" && caddy_prev=true
  sudo test -f "\$absent" && caddy_absent=true
  caddyfile_prev=false
  caddyfile_absent_marker=false
  sudo test -f "\$caddyfile_backup" && caddyfile_prev=true
  sudo test -f "\$caddyfile_absent" && caddyfile_absent_marker=true
  server_prev=false
  sudo test -f "\$server_backup" && server_prev=true
  server_absent_marker=false
  sudo test -f "\$server_absent" && server_absent_marker=true
  relay_unit_prev=false
  sudo test -f "\$relay_unit_backup" && relay_unit_prev=true
  relay_unit_absent_marker=false
  sudo test -f "\$relay_unit_absent" && relay_unit_absent_marker=true
  legacy_backup=false
  sudo test -f "\$LEGACY_BACKUP" && legacy_backup=true
  app_legacy_absent=false
  if [[ "\$server_prev" != "true" && "\$relay_unit_prev" != "true" && "\$server_absent_marker" != "true" && "\$relay_unit_absent_marker" != "true" ]]; then
    app_legacy_absent=true
  fi
  caddyfile_legacy_absent=false
  if [[ "\$caddyfile_prev" != "true" && "\$caddyfile_absent_marker" != "true" ]]; then
    caddyfile_legacy_absent=true
  fi
  # A legacy adoption writes its intent marker before materializing absence
  # markers, then removes it before updating the snapshot marker. If the
  # session was interrupted mid-adoption, the marker lets the next deploy
  # finish the same migration instead of rejecting the partial state.
  snapshot_adoption_resume=false
  adoption_caddyfile_absent=false
  adoption_app_absent=false
  if sudo test -f "\$snapshot_adoption"; then
    adoption_id="\$(sudo sed -n '1p' "\$snapshot_adoption" 2>/dev/null || true)"
    adoption_caddyfile_raw="\$(sudo sed -n '2p' "\$snapshot_adoption" 2>/dev/null || true)"
    adoption_app_raw="\$(sudo sed -n '3p' "\$snapshot_adoption" 2>/dev/null || true)"
    if [[ "\$adoption_id" == "\$snapshot_id" &&
      ("\$adoption_caddyfile_raw" == "true" || "\$adoption_caddyfile_raw" == "false") &&
      ("\$adoption_app_raw" == "true" || "\$adoption_app_raw" == "false") ]]; then
      snapshot_adoption_resume=true
      adoption_caddyfile_absent="\$adoption_caddyfile_raw"
      adoption_app_absent="\$adoption_app_raw"
      caddyfile_legacy_absent="\$adoption_caddyfile_absent"
      app_legacy_absent="\$adoption_app_absent"
    fi
  fi
  app_state_valid=true
  if [[ "\$server_prev" == "true" && "\$server_absent_marker" == "true" ]]; then
    app_state_valid=false
  fi
  if [[ "\$relay_unit_prev" == "true" && "\$relay_unit_absent_marker" == "true" ]]; then
    app_state_valid=false
  fi
  if [[ "\$server_prev" != "\$relay_unit_prev" || "\$server_absent_marker" != "\$relay_unit_absent_marker" ]]; then
    app_state_valid=false
  fi
  if [[ "\$snapshot_adoption_resume" == "true" && "\$adoption_app_absent" == "true" ]]; then
    # Partial app absence markers are expected while resuming adoption.
    app_state_valid=true
    if [[ "\$server_prev" == "true" || "\$relay_unit_prev" == "true" ]]; then
      app_state_valid=false
    fi
  fi
  new_format_markers=false
  if [[ "\$caddyfile_absent_marker" == "true" || "\$server_absent_marker" == "true" || "\$relay_unit_absent_marker" == "true" ]]; then
    new_format_markers=true
  fi
  foreign_snapshot_valid=true
  if [[ "\$caddy_prev" == "\$caddy_absent" ]]; then
    foreign_snapshot_valid=false
  fi
  if [[ "\$caddyfile_prev" == "true" && "\$caddyfile_absent_marker" == "true" ]]; then
    foreign_snapshot_valid=false
  fi
  if [[ "\$snapshot_adoption_resume" == "true" && "\$adoption_caddyfile_absent" == "true" && "\$caddyfile_prev" == "true" ]]; then
    foreign_snapshot_valid=false
  fi
  if [[ "\$app_state_valid" != "true" ]]; then
    foreign_snapshot_valid=false
  fi
  # New-format snapshots record Caddyfile and app absence explicitly. Any
  # new-only absence marker therefore requires the rest of the snapshot to be
  # explicit too; a missing app/Caddyfile state is an incomplete capture.
  if [[ "\$new_format_markers" == "true" ]]; then
    if [[ "\$snapshot_adoption_resume" != "true" && ("\$caddyfile_legacy_absent" == "true" || "\$app_legacy_absent" == "true") ]]; then
      foreign_snapshot_valid=false
    fi
  else
    # Legacy snapshots from the previous deploy script only marked absent
    # Caddy units. An absent /etc/caddy/Caddyfile had no marker, and an absent
    # relay app had neither .previous nor a marker. Accept those absence states
    # only when self-consistent with a genuine legacy snapshot:
    # - A legacy app absence requires either a legacy github-relay backup
    #   (first cutover) or an absent Caddyfile (blank host); otherwise it is
    #   an incomplete capture of an existing installation.
    # - A legacy absent Caddyfile is accepted even with app backups present
    #   (the previous script left no marker); rollback then removes the newly
    #   installed Caddyfile. This is intentionally indistinguishable from a
    #   corrupt snapshot that deleted Caddyfile.previous, because the previous
    #   script wrote no format marker.
    if [[ "\$app_legacy_absent" == "true" && "\$legacy_backup" != "true" && "\$caddyfile_legacy_absent" != "true" ]]; then
      foreign_snapshot_valid=false
    fi
  fi
  if [[ "\$foreign_snapshot_valid" != "true" ]]; then
    echo "::error::Existing deploy snapshot '\${snapshot_id:-<empty>}' on VM is incomplete or inconsistent; refusing to overwrite live artifacts or backups." >&2
    cleanup_stage
    exit 1
  fi
  if [[ "\$caddyfile_legacy_absent" == "true" || "\$app_legacy_absent" == "true" ]]; then
    if [[ "\$snapshot_adoption_resume" != "true" ]]; then
      write_snapshot_adoption_intent "\$caddyfile_legacy_absent" "\$app_legacy_absent"
    fi
  fi
  if [[ "\$caddyfile_legacy_absent" == "true" ]]; then
    sudo touch "\$caddyfile_absent"
  fi
  if [[ "\$app_legacy_absent" == "true" ]]; then
    sudo touch "\$server_absent" "\$relay_unit_absent"
  fi
  if sudo test -f "\$snapshot_adoption"; then
    sudo rm -f "\$snapshot_adoption"
  fi
  write_snapshot_marker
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
  if sudo test -f "\${CADDY_DIR}/Caddyfile"; then
    backup_if_present "\${CADDY_DIR}/Caddyfile" "\$caddyfile_backup"
    sudo rm -f "\$caddyfile_absent"
  else
    sudo rm -f "\$caddyfile_backup"
    sudo touch "\$caddyfile_absent"
  fi
  if sudo test -f "\${OPT_DIR}/server.mjs"; then
    backup_if_present "\${OPT_DIR}/server.mjs" "\$server_backup"
    sudo rm -f "\$server_absent"
  else
    sudo rm -f "\$server_backup"
    sudo touch "\$server_absent"
  fi
  if sudo test -f "\${SYSTEMD_DIR}/github-app-relay.service"; then
    backup_if_present "\${SYSTEMD_DIR}/github-app-relay.service" "\$relay_unit_backup"
    sudo rm -f "\$relay_unit_absent"
  else
    sudo rm -f "\$relay_unit_backup"
    sudo touch "\$relay_unit_absent"
  fi
  if sudo test -f "\$LEGACY_UNIT"; then
    backup_if_present "\$LEGACY_UNIT" "\$LEGACY_BACKUP"
  fi
  write_snapshot_marker
fi
if ! sudo bash startup.sh --prepare-caddy < /dev/null || ! caddy validate --config Caddyfile --adapter caddyfile >/dev/null; then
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
  sudo cmp -s Caddyfile "\$caddyfile_backup" &&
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
DEPLOY_LOCKED
lock_rc=0
sudo flock -n -E 75 "${RELAY_OPT_DIR}/.deploy.lock" \
  sudo -H -u "\$remote_user" bash "\$locked_script" "\$outer_stage_dir" "\$outer_stage_archive" \
  "${RELAY_OPT_DIR}" "${RELAY_SYSTEMD_DIR}" "${RELAY_CADDY_DIR}" \
  "${RELAY_HEALTH_ATTEMPTS}" "${RELAY_HEALTH_SLEEP_SECONDS}" "${RELAY_CURL_CONNECT_TIMEOUT}" \
  < /dev/null || lock_rc=\$?
if [[ "\$lock_rc" -eq 75 ]]; then
  if [[ ! -e "\$outer_stage_dir" ]]; then
    rm -f -- "\$outer_stage_archive"
  fi
  echo "::error::VM deploy lock is held by another deploy; no changes applied (exit 75)." >&2
fi
exit "\$lock_rc"
EOF
)

REMOTE_ROLLBACK_SCRIPT=$(cat <<EOF
set -euo pipefail
remote_user="\$(id -un)"
outer_home="\$HOME"
outer_stage_dir="\$outer_home/${REMOTE_STAGE}"
outer_stage_archive="\$outer_home/${ARCHIVE_NAME}"
sudo install -d -m 0755 "${RELAY_OPT_DIR}"
locked_script="\$(mktemp "\${TMPDIR:-/tmp}/github-app-relay-locked.XXXXXX")"
trap 'rm -f -- "\$locked_script"' EXIT
cat > "\$locked_script" <<'DEPLOY_LOCKED'
set -euo pipefail
$REMOTE_COMMON_PREAMBLE
$REMOTE_PRESERVE_STAGE_TRAP

$REMOTE_ROLLBACK_HELPERS

snapshot_id=""
if sudo test -f "\$SNAPSHOT_MARKER"; then
  snapshot_id="\$(sudo cat "\$SNAPSHOT_MARKER" 2>/dev/null || true)"
fi
if [[ "\$snapshot_id" != "\$DEPLOY_ID" ]]; then
  echo "No matching deploy snapshot (\$DEPLOY_ID) on VM; skipping rollback." >&2
  cleanup_stage
  exit 0
fi

if rollback_relay; then
  if [[ "\$ROLLBACK_KIND" == "absent" ]]; then
    echo "External-check rollback removed first-deploy github-app-relay artifacts." >&2
  else
    echo "External-check rollback restored healthy loopback /healthz (\$ROLLBACK_TARGET)." >&2
  fi
  cleanup_terminal
  exit 0
fi
if [[ -z "\$ROLLBACK_KIND" ]]; then
  echo "::error::No previous artifact or legacy unit found to roll back to." >&2
else
  echo "::error::External-check rollback failed to restore a healthy loopback /healthz." >&2
fi
cleanup_terminal
exit 1
DEPLOY_LOCKED
lock_rc=0
sudo flock -n -E 75 "${RELAY_OPT_DIR}/.deploy.lock" \
  sudo -H -u "\$remote_user" bash "\$locked_script" "\$outer_stage_dir" "\$outer_stage_archive" \
  "${RELAY_OPT_DIR}" "${RELAY_SYSTEMD_DIR}" "${RELAY_CADDY_DIR}" \
  "${RELAY_HEALTH_ATTEMPTS}" "${RELAY_HEALTH_SLEEP_SECONDS}" "${RELAY_CURL_CONNECT_TIMEOUT}" \
  < /dev/null || lock_rc=\$?
if [[ "\$lock_rc" -eq 75 ]]; then
  if [[ ! -e "\$outer_stage_dir" ]]; then
    rm -f -- "\$outer_stage_archive"
  fi
  echo "::error::VM deploy lock is held by another deploy; rollback not run (exit 75)." >&2
fi
exit "\$lock_rc"
EOF
)

REMOTE_FINALIZE_LEGACY_SCRIPT=$(cat <<EOF
set -euo pipefail
remote_user="\$(id -un)"
outer_home="\$HOME"
outer_stage_dir="\$outer_home/${REMOTE_STAGE}"
outer_stage_archive="\$outer_home/${ARCHIVE_NAME}"
sudo install -d -m 0755 "${RELAY_OPT_DIR}"
locked_script="\$(mktemp "\${TMPDIR:-/tmp}/github-app-relay-locked.XXXXXX")"
trap 'rm -f -- "\$locked_script"' EXIT
cat > "\$locked_script" <<'DEPLOY_LOCKED'
set -euo pipefail
$REMOTE_COMMON_PREAMBLE
trap cleanup_stage EXIT

if ! snapshot_marker_owned; then
  echo "Deploy snapshot marker no longer matches (\$DEPLOY_ID); skipping legacy unit cleanup." >&2
  cleanup_stage
  exit 0
fi

removed=false
if sudo test -f "\$LEGACY_UNIT"; then
  sudo systemctl disable --now github-relay >/dev/null 2>&1 || true
  sudo rm -f "\$LEGACY_UNIT"
  removed=true
fi
if snapshot_marker_owned; then
  sudo rm -f "\$SNAPSHOT_MARKER"
fi
if sudo test -f "\$LEGACY_BACKUP"; then
  sudo rm -f "\$LEGACY_BACKUP"
fi
if [[ "\$removed" == "true" ]]; then
  sudo systemctl daemon-reload
  echo "Removed retired legacy github-relay.service unit."
fi
cleanup_stage
DEPLOY_LOCKED
lock_rc=0
sudo flock -n -E 75 "${RELAY_OPT_DIR}/.deploy.lock" \
  sudo -H -u "\$remote_user" bash "\$locked_script" "\$outer_stage_dir" "\$outer_stage_archive" \
  "${RELAY_OPT_DIR}" "${RELAY_SYSTEMD_DIR}" "${RELAY_CADDY_DIR}" \
  "${RELAY_HEALTH_ATTEMPTS}" "${RELAY_HEALTH_SLEEP_SECONDS}" "${RELAY_CURL_CONNECT_TIMEOUT}" \
  < /dev/null || lock_rc=\$?
if [[ "\$lock_rc" -eq 75 ]]; then
  if [[ ! -e "\$outer_stage_dir" ]]; then
    rm -f -- "\$outer_stage_archive"
  fi
  echo "::error::VM deploy lock is held by another deploy; legacy cleanup skipped (exit 75)." >&2
fi
exit "\$lock_rc"
EOF
)

echo "Installing and verifying on ${RELAY_GCP_INSTANCE}..."
apply_rc=0
gcloud_ssh "$REMOTE_APPLY_SCRIPT" < /dev/null || apply_rc=$?
if [[ "$apply_rc" -eq 255 ]]; then
  echo "::error::SSH transport failed during apply on ${RELAY_GCP_INSTANCE} (exit 255); attempting guarded rollback..." >&2
  rollback_rc=0
  gcloud_ssh "$REMOTE_ROLLBACK_SCRIPT" < /dev/null || rollback_rc=$?
  if [[ "$rollback_rc" -eq 255 ]]; then
    cleanup_remote_stage
  fi
  exit 1
fi
if [[ "$apply_rc" -ne 0 ]]; then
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
  rollback_rc=0
  gcloud_ssh "$REMOTE_ROLLBACK_SCRIPT" < /dev/null || rollback_rc=$?
  if [[ "$rollback_rc" -eq 255 ]]; then
    cleanup_remote_stage
  fi
  exit 1
fi

# Only remove the retired legacy github-relay unit after external HTTPS is verified.
finalize_rc=0
gcloud_ssh "$REMOTE_FINALIZE_LEGACY_SCRIPT" < /dev/null || finalize_rc=$?
if [[ "$finalize_rc" -ne 0 ]]; then
  if [[ "$finalize_rc" -eq 255 ]]; then
    cleanup_remote_stage
  fi
  exit 1
fi

echo "GitHub App relay deployed and verified: /healthz=ok, unlisted path=403."
