import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createNetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, it } from 'vitest';

const RELAY_DIR = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const DEPLOY_SCRIPT = join(RELAY_DIR, 'deploy', 'deploy.sh');
const STARTUP_SCRIPT = join(RELAY_DIR, 'deploy', 'startup.sh');
const NODE_PIN_LINES = readFileSync(STARTUP_SCRIPT, 'utf8')
  .split('\n')
  .filter(line => /^NODE_(?:VERSION|SHA256|TARBALL)=/.test(line))
  .join('\n');

const DEFAULT_APP_SERVER = 'console.log("app-relay-v1");\n';
const DEFAULT_APP_UNIT = '[Unit]\nDescription=app-relay-v1\n';
const DEFAULT_DEPLOY_SERVER = 'console.log("app-relay-v2");\n';
const DEFAULT_DEPLOY_UNIT = '[Unit]\nDescription=app-relay-v2\n';
const DEFAULT_INITIAL_CADDYFILE = 'github-app-relay.kiloapps.io {\n  encode zstd gzip\n}\n';
const DEFAULT_DEPLOY_CADDYFILE = 'github-app-relay.kiloapps.io {\n  header X-Relay updated\n}\n';
const SUBPROCESS_TIMEOUT_MS = 10_000;

type FixtureOptions = {
  deployServer?: string;
  deployUnit?: string;
  deployCaddyfile?: string;
  config?: {
    publicOrigin: string;
    loopbackHost: string;
    loopbackPort: number;
  };
};

type Fixture = {
  root: string;
  copiedScript: string;
  bin: string;
  logFile: string;
  fakeKey: string;
  vmHome: string;
  optDir: string;
  systemdDir: string;
  caddyDir: string;
  stateDir: string;
};

const fixtures: string[] = [];

function writeExecutable(path: string, content: string) {
  writeFileSync(path, content);
  chmodSync(path, 0o755);
}

function writeNodeMetadata(root: string, relayDir: string) {
  const nodeCacheDir = join(root, '.github', 'actions', 'pnpm-store', 'node-cache');
  mkdirSync(nodeCacheDir, { recursive: true });
  writeFileSync(join(root, '.nvmrc'), readFileSync(join(REPO_ROOT, '.nvmrc')));
  writeFileSync(
    join(nodeCacheDir, 'checksums.json'),
    readFileSync(
      join(REPO_ROOT, '.github', 'actions', 'pnpm-store', 'node-cache', 'checksums.json')
    )
  );
  writeFileSync(join(relayDir, 'package.json'), readFileSync(join(RELAY_DIR, 'package.json')));
}

function createFixture(options: FixtureOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'relay-deploy-resilience-'));
  fixtures.push(root);
  const relayDir = join(root, 'services', 'github-app-relay');
  const deployDir = join(relayDir, 'deploy');
  const distDir = join(relayDir, 'dist');
  mkdirSync(deployDir, { recursive: true });
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, 'server.mjs'), options.deployServer ?? DEFAULT_DEPLOY_SERVER);
  writeFileSync(join(deployDir, 'Caddyfile'), options.deployCaddyfile ?? DEFAULT_DEPLOY_CADDYFILE);
  writeFileSync(
    join(deployDir, 'github-app-relay.service'),
    options.deployUnit ?? DEFAULT_DEPLOY_UNIT
  );
  writeFileSync(
    join(deployDir, 'config.json'),
    `${JSON.stringify(
      options.config ?? {
        publicOrigin: 'https://github-app-relay.kiloapps.io',
        loopbackHost: '127.0.0.1',
        loopbackPort: 8080,
      },
      null,
      2
    )}\n`
  );
  writeNodeMetadata(root, relayDir);
  writeFileSync(
    join(deployDir, 'startup.sh'),
    `#!/usr/bin/env bash
set -euo pipefail
${NODE_PIN_LINES}
[[ $1 == --prepare-caddy ]] || exit 1
if [[ -f "$VM_STATE_DIR/fail-startup" ]]; then
  echo "startup failed" >&2
  exit 1
fi
if [[ -f "$VM_STATE_DIR/consume-stdin-during-startup" ]]; then
  cat > /dev/null || true
fi
if [[ -f "$VM_STATE_DIR/new-caddy-unit" ]]; then
  cp "$VM_STATE_DIR/new-caddy-unit" "$RELAY_SYSTEMD_DIR/caddy.service"
fi
`
  );
  const copiedScript = join(deployDir, 'deploy.sh');
  writeFileSync(copiedScript, readFileSync(DEPLOY_SCRIPT, 'utf8'), { mode: 0o755 });
  chmodSync(copiedScript, 0o755);

  const vmRoot = join(root, 'vm');
  const vmHome = join(vmRoot, 'home');
  const optDir = join(vmRoot, 'opt', 'github-app-relay');
  const systemdDir = join(vmRoot, 'etc', 'systemd', 'system');
  const caddyDir = join(vmRoot, 'etc', 'caddy');
  const stateDir = join(vmRoot, 'state');
  for (const directory of [vmHome, optDir, systemdDir, caddyDir, stateDir]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(join(optDir, 'server.mjs'), DEFAULT_APP_SERVER);
  writeFileSync(join(systemdDir, 'github-app-relay.service'), DEFAULT_APP_UNIT);
  writeFileSync(join(systemdDir, 'caddy.service'), '[Unit]\nDescription=caddy-fixed\n');
  writeFileSync(join(caddyDir, 'Caddyfile'), DEFAULT_INITIAL_CADDYFILE);
  for (const file of [
    'active-github-app-relay',
    'enabled-github-app-relay',
    'active-caddy',
    'enabled-caddy',
    'pinned-caddy',
  ]) {
    writeFileSync(join(stateDir, file), '1');
  }

  const bin = join(root, 'bin');
  mkdirSync(bin);
  const logFile = join(root, 'calls.log');
  writeFileSync(logFile, '');
  const fakeKey = join(root, 'fake-key');
  writeFileSync(fakeKey, 'fake', { mode: 0o600 });

  writeExecutable(
    join(bin, 'sudo'),
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "-H" || "\${1:-}" == "-u" || "\${1:-}" == "-E" ]]; then
  while [[ "\${1:-}" == -* ]]; do
    case "$1" in
      -u) shift 2 ;;
      -H|-E) shift ;;
      *) break ;;
    esac
  done
  exec "$@"
fi
if [[ "$*" == "test /proc/123/exe -ef /usr/local/bin/caddy" ]]; then
  test -f "$VM_STATE_DIR/pinned-caddy"
elif [[ -f "$VM_STATE_DIR/fail-rollback-restore" && "$1" == "install" && "$*" == *"server.mjs.rollback"* ]]; then
  exit 1
elif [[ -f "$VM_STATE_DIR/drop-legacy-adoption" && "\${1:-}" == "touch" && "$*" == *"Caddyfile.was-absent"* ]]; then
  "$@"
  rm -f "$VM_STATE_DIR/drop-legacy-adoption"
  touch "$VM_STATE_DIR/transport-dropped"
  kill -TERM "$PPID"
  exit 143
elif [[ "$1" == "flock" ]]; then
  # Simulate sudo's default env_reset/always_set_home behavior on Debian/Ubuntu:
  # locked remote scripts must not depend on the invoking user's HOME.
  mkdir -p "$VM_STATE_DIR/sudo-root-home"
  export HOME="$VM_STATE_DIR/sudo-root-home"
  exec "$@"
else
  exec "$@"
fi
`
  );
  writeExecutable(join(bin, 'journalctl'), '#!/usr/bin/env bash\nexit 0\n');
  writeExecutable(join(bin, 'caddy'), '#!/usr/bin/env bash\nexit 0\n');
  writeExecutable(
    join(bin, 'curl'),
    `#!/usr/bin/env bash
set -euo pipefail
printf 'curl %s\\n' "$*" >> "$VM_STATE_DIR/curl.log"
start_lock_holder() {
  local name="$1"
  local ready="$VM_STATE_DIR/$name-ready"
  rm -f "$ready" "$VM_STATE_DIR/$name.pid"
  setsid flock "$VM_OPT_DIR/.deploy.lock" bash -c 'touch "$1"; sleep 30' bash "$ready" >/dev/null 2>&1 &
  echo "$!" > "$VM_STATE_DIR/$name.pid"
  for _ in $(seq 1 500); do
    if [[ -f "$ready" ]]; then return 0; fi
    sleep 0.01
  done
  return 1
}
loopback_matched=false
for loopback_base in "\${FAKE_LOOPBACK_BASE:-http://127.0.0.1:8080}" "\${FAKE_LOOPBACK_BASE_2:-}"; do
  if [[ -n "$loopback_base" && "$*" == *"$loopback_base/healthz"* ]]; then
    loopback_matched=true
    break
  fi
done
if [[ "$loopback_matched" == "true" ]]; then
  if [[ -f "$VM_STATE_DIR/active-github-app-relay" ]]; then
    printf '%s' "$FAKE_LOOPBACK_NEW"
  elif [[ -f "$VM_STATE_DIR/active-github-relay" ]]; then
    printf 'ok'
  else
    printf 'down'
  fi
elif [[ "$*" == *"http://"*"/healthz"* ]]; then
  printf 'down'
elif [[ "$*" == *"/healthz"* ]]; then
  if [[ -f "$VM_STATE_DIR/overwrite-marker-before-finalize" ]]; then
    printf 'other-deploy\\n' > "$VM_OPT_DIR/.deploy-snapshot-id"
  fi
  if [[ -f "$VM_STATE_DIR/lock-before-rollback" ]]; then
    start_lock_holder rollback
  fi
  if [[ -f "$VM_STATE_DIR/lock-before-finalize" ]]; then
    start_lock_holder finalize
  fi
  printf '%s' "$FAKE_EXTERNAL_HEALTH"
else
  printf '%s' "$FAKE_EXTERNAL_REFUSAL"
fi
`
  );
  writeExecutable(
    join(bin, 'systemctl'),
    `#!/usr/bin/env bash
set -euo pipefail
cmd="$1"; shift
case "$cmd" in
  daemon-reload)
    if [[ -f "$VM_STATE_DIR/fail-daemon-reload-after-legacy-remove" && ! -f "$RELAY_SYSTEMD_DIR/github-relay.service" ]]; then
      exit 1
    fi
    ;;
  reenable) touch "$VM_STATE_DIR/enabled-$1" ;;
  show) echo 123 ;;
  is-active)
    if [[ "$1" == "--quiet" ]]; then shift; fi
    test -f "$VM_STATE_DIR/active-$1"
    ;;
  enable)
    now=false
    if [[ "\${1:-}" == "--now" ]]; then now=true; shift; fi
    touch "$VM_STATE_DIR/enabled-$1"
    if [[ "$now" == "true" ]]; then touch "$VM_STATE_DIR/active-$1"; fi
    ;;
  disable)
    now=false
    if [[ "\${1:-}" == "--now" ]]; then now=true; shift; fi
    rm -f "$VM_STATE_DIR/enabled-$1"
    if [[ "$now" == "true" ]]; then rm -f "$VM_STATE_DIR/active-$1"; fi
    ;;
  restart|reload)
    if [[ "$cmd" == "restart" && "$1" == "github-app-relay" ]]; then
      if [[ -f "$VM_STATE_DIR/overwrite-marker-on-restart" ]]; then
        printf 'other-deploy\\n' > "$VM_OPT_DIR/.deploy-snapshot-id"
      fi
      if [[ -f "$VM_STATE_DIR/overwrite-marker-on-second-restart" ]]; then
        restarts_file="$VM_STATE_DIR/app-restart-count"
        count=0
        if [[ -f "$restarts_file" ]]; then count="$(cat "$restarts_file")"; fi
        count=$((count + 1))
        echo "$count" > "$restarts_file"
        if (( count >= 2 )); then
          printf 'other-deploy\\n' > "$VM_OPT_DIR/.deploy-snapshot-id"
        fi
      fi
    fi
    if [[ "$cmd" == "restart" && "$1" == "github-app-relay" && -f "$VM_STATE_DIR/drop-restart" ]]; then
      if [[ -f "$VM_STATE_DIR/fail-validation-on-retry" ]]; then
        touch "$VM_STATE_DIR/fail-startup"
      fi
      rm -f "$VM_STATE_DIR/drop-restart"
      touch "$VM_STATE_DIR/transport-dropped"
      kill -TERM "$PPID"
      exit 143
    fi
    if [[ "$1" == "caddy" ]]; then
      echo "$cmd" > "$VM_STATE_DIR/caddy-action"
      if [[ "$cmd" == "reload" && -f "$VM_STATE_DIR/fail-reload" ]]; then exit 1; fi
      if [[ "$cmd" == "restart" && -f "$VM_STATE_DIR/fail-caddy-restart" ]]; then exit 1; fi
    fi
    touch "$VM_STATE_DIR/active-$1"
    ;;
  *) exit 1 ;;
esac
`
  );
  writeExecutable(
    join(bin, 'gcloud'),
    `#!/usr/bin/env bash
set -euo pipefail
log_line="$(printf '%s' "$*" | tr '\\n' ' ')"
printf 'gcloud %s\\n' "$log_line" >> "$CALLS_LOG"
stall_for_fault() {
  local fault_kind="$1"
  if [[ "\${FAULT_STALL_KIND:-}" != "$fault_kind" ]]; then
    return 0
  fi
  local attempts_file="$VM_STATE_DIR/stall-\${fault_kind}-attempts"
  local attempts=0
  if [[ -f "$attempts_file" ]]; then attempts="$(cat "$attempts_file")"; fi
  attempts=$((attempts + 1))
  echo "$attempts" > "$attempts_file"
  if (( attempts <= \${FAULT_STALL_COUNT:-1} )); then
    exec 3<>"/dev/tcp/127.0.0.1/\${FAULT_STALL_PORT:?FAULT_STALL_PORT must be set}"
    read -r -u 3 || true
    exit 255
  fi
}
sub="$2"
if [[ "$sub" == "scp" ]]; then
  stall_for_fault scp
  args=("$@")
  dest="\${args[\${#args[@]}-1]}"
  rel="\${dest#*:}"
  mkdir -p "$VM_HOME/$rel"
  for ((i=0; i<\${#args[@]}-1; i++)); do
    if [[ -f "\${args[$i]}" ]]; then
      cp "\${args[$i]}" "$VM_HOME/$rel/"
    fi
  done
  if [[ -f "$VM_STATE_DIR/corrupt-scp" ]]; then
    if [[ -f "$VM_HOME/$rel/server.mjs" ]]; then
      printf 'corrupt\\n' >> "$VM_HOME/$rel/server.mjs"
    fi
    for archive in "$VM_HOME/$rel"*.tar.gz; do
      if [[ -f "$archive" ]]; then
        corrupt_dir="$(mktemp -d)"
        tar -xzf "$archive" -C "$corrupt_dir"
        printf 'corrupt\\n' >> "$corrupt_dir/server.mjs"
        tar -czf "$archive" -C "$corrupt_dir" \\
          server.mjs Caddyfile github-app-relay.service startup.sh
        rm -rf "$corrupt_dir"
      fi
    done
  fi
  if [[ "\${FAULT_SCP_255:-}" == "1" ]]; then
    exit 255
  fi
  exit 0
fi
if [[ "$sub" != "ssh" ]]; then exit 1; fi
cmd=""
for arg in "$@"; do
  case "$arg" in --command=*) cmd="\${arg#--command=}" ;; esac
done
kind=other
if [[ "$cmd" == *"Removed retired legacy github-relay.service unit."* ]]; then
  kind=finalize
elif [[ "$cmd" == *"install_atomic"* ]]; then
  kind=apply
elif [[ "$cmd" == *"server.mjs.rollback"* ]]; then
  kind=rollback
fi
if [[ "$kind" == "apply" ]]; then
  attempts_file="$VM_STATE_DIR/apply-attempts"
  attempts=0
  if [[ -f "$attempts_file" ]]; then attempts="$(cat "$attempts_file")"; fi
  attempts=$((attempts + 1))
  echo "$attempts" > "$attempts_file"
  if (( attempts <= \${FAULT_APPLY_255_COUNT:-0} )); then
    if [[ "\${FAULT_CONSUME_STDIN_ON_255:-}" == "1" ]]; then
      cat > /dev/null || true
    fi
    exit 255
  fi
  if [[ -f "$VM_STATE_DIR/reject-apply" ]]; then exit 255; fi
  if [[ -f "$VM_STATE_DIR/hold-lock-first-apply" && "$attempts" -eq 1 ]]; then
    archive="$(ls "$VM_HOME"/github-app-relay-deploy-*.tar.gz | head -n1)"
    stage_dir="$VM_HOME/$(basename "$archive" .tar.gz)"
    mkdir -p "$stage_dir"
    printf 'holder-owned\n' > "$stage_dir/active-holder"
    ready_file="$VM_STATE_DIR/same-stage-lock-ready"
    rm -f "$ready_file" "$VM_STATE_DIR/same-stage.pid"
    setsid flock "$VM_OPT_DIR/.deploy.lock" bash -c 'touch "$1"; sleep 30' bash "$ready_file" >/dev/null 2>&1 &
    echo "$!" > "$VM_STATE_DIR/same-stage.pid"
    ready=false
    for _ in $(seq 1 500); do
      if [[ -f "$ready_file" ]]; then ready=true; break; fi
      sleep 0.01
    done
    if [[ "$ready" != "true" ]]; then
      echo "same-stage lock holder never became ready" >&2
      exit 1
    fi
    exit 255
  fi
fi
stall_for_fault "$kind"
rc=0
HOME="$VM_HOME" PATH="$FAKE_BIN:$PATH" bash -c "$cmd" || rc=$?
if [[ "$kind" == "apply" && -f "$VM_STATE_DIR/transport-dropped" ]]; then
  rm -f "$VM_STATE_DIR/transport-dropped"
  if [[ "\${FAULT_FAIL_RETRY_AFTER_DROP:-}" == "1" ]]; then
    touch "$VM_STATE_DIR/reject-apply"
  fi
  exit 255
fi
exit "$rc"
`
  );

  return {
    root,
    copiedScript,
    bin,
    logFile,
    fakeKey,
    vmHome,
    optDir,
    systemdDir,
    caddyDir,
    stateDir,
  } satisfies Fixture;
}

function runDeploy(fixture: Fixture, envOverrides: Record<string, string> = {}) {
  writeFileSync(fixture.logFile, '');
  return spawnSync('bash', [fixture.copiedScript], {
    cwd: fixture.root,
    encoding: 'utf8',
    timeout: SUBPROCESS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    env: {
      ...process.env,
      FAKE_BIN: fixture.bin,
      VM_HOME: fixture.vmHome,
      VM_STATE_DIR: fixture.stateDir,
      VM_OPT_DIR: fixture.optDir,
      FAKE_LOOPBACK_NEW: 'ok',
      FAKE_EXTERNAL_HEALTH: 'ok',
      FAKE_EXTERNAL_REFUSAL: '403',
      GCLOUD_BIN: join(fixture.bin, 'gcloud'),
      CURL_BIN: join(fixture.bin, 'curl'),
      RELAY_OPT_DIR: fixture.optDir,
      RELAY_SYSTEMD_DIR: fixture.systemdDir,
      RELAY_CADDY_DIR: fixture.caddyDir,
      RELAY_SKIP_BUILD: 'true',
      RELAY_SSH_KEY_FILE: fixture.fakeKey,
      RELAY_HEALTH_ATTEMPTS: '1',
      RELAY_HEALTH_SLEEP_SECONDS: '0',
      RELAY_EXTERNAL_HEALTH_ATTEMPTS: '1',
      RELAY_EXTERNAL_HEALTH_SLEEP_SECONDS: '0',
      RELAY_SSH_ATTEMPTS: '2',
      RELAY_SSH_RETRY_SLEEP_SECONDS: '0',
      CALLS_LOG: fixture.logFile,
      ...envOverrides,
    },
  });
}

function stagedDirectories(fixture: Fixture) {
  return readdirSync(fixture.vmHome).filter(name => name.startsWith('github-app-relay-deploy-'));
}

function readLog(fixture: Fixture) {
  return readFileSync(fixture.logFile, 'utf8');
}

function applyAttempts(fixture: Fixture) {
  const path = join(fixture.stateDir, 'apply-attempts');
  return existsSync(path) ? Number(readFileSync(path, 'utf8').trim()) : 0;
}

function stopLockHolder(fixture: Fixture, name: string) {
  const pidPath = join(fixture.stateDir, `${name}.pid`);
  if (!existsSync(pidPath)) return;
  const pid = Number(readFileSync(pidPath, 'utf8').trim());
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The holder may already have exited.
  }
  rmSync(pidPath, { force: true });
}

async function startBlackholeListener() {
  const sockets = new Set<Socket>();
  const server = createNetServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected a TCP address');
  }
  return {
    port: address.port,
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe('github-app-relay deploy resilience', () => {
  afterAll(() => {
    for (const fixture of fixtures) {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('renders canonical config.json into Caddyfile and systemd unit and probes its loopback address', () => {
    const config = {
      publicOrigin: 'https://relay.example.test',
      loopbackHost: '127.0.0.2',
      loopbackPort: 18080,
    };
    const fixture = createFixture({
      config,
      deployCaddyfile: '{$RELAY_PUBLIC_HOST} {\n  reverse_proxy {$RELAY_LOOPBACK_ADDR}\n}\n',
      deployUnit:
        '[Service]\nEnvironment=RELAY_PUBLIC_URL={$RELAY_PUBLIC_URL}\nEnvironment=RELAY_LOOPBACK_HOST={$RELAY_LOOPBACK_HOST}\nEnvironment=RELAY_PORT={$RELAY_PORT}\n',
    });
    const result = runDeploy(fixture, { FAKE_LOOPBACK_BASE: 'http://127.0.0.2:18080' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
      'relay.example.test {\n  reverse_proxy 127.0.0.2:18080\n}\n'
    );
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
      '[Service]\nEnvironment=RELAY_PUBLIC_URL=https://relay.example.test\nEnvironment=RELAY_LOOPBACK_HOST=127.0.0.2\nEnvironment=RELAY_PORT=18080\n'
    );
    const curlLog = readFileSync(join(fixture.stateDir, 'curl.log'), 'utf8');
    assert.match(curlLog, /http:\/\/127\.0\.0\.2:18080\/healthz/);
    assert.match(curlLog, /https:\/\/relay\.example\.test\/healthz/);
    assert.match(
      curlLog,
      /https:\/\/relay\.example\.test\/sts-github-app\/orgs\/Other-Org\/installation/
    );
  });

  it('honors RELAY_PUBLIC_URL, RELAY_LOOPBACK_HOST, and RELAY_PORT overrides when rendering and probing', () => {
    const fixture = createFixture({
      deployCaddyfile: '{$RELAY_PUBLIC_HOST} {\n  reverse_proxy {$RELAY_LOOPBACK_ADDR}\n}\n',
      deployUnit:
        '[Service]\nEnvironment=RELAY_PUBLIC_URL={$RELAY_PUBLIC_URL}\nEnvironment=RELAY_LOOPBACK_HOST={$RELAY_LOOPBACK_HOST}\nEnvironment=RELAY_PORT={$RELAY_PORT}\n',
    });
    const result = runDeploy(fixture, {
      RELAY_PUBLIC_URL: 'https://override.example.test',
      RELAY_LOOPBACK_HOST: '127.0.0.3',
      RELAY_PORT: '19090',
      FAKE_LOOPBACK_BASE: 'http://127.0.0.3:19090',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
      'override.example.test {\n  reverse_proxy 127.0.0.3:19090\n}\n'
    );
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
      '[Service]\nEnvironment=RELAY_PUBLIC_URL=https://override.example.test\nEnvironment=RELAY_LOOPBACK_HOST=127.0.0.3\nEnvironment=RELAY_PORT=19090\n'
    );
    const curlLog = readFileSync(join(fixture.stateDir, 'curl.log'), 'utf8');
    assert.match(curlLog, /http:\/\/127\.0\.0\.3:19090\/healthz/);
    assert.match(curlLog, /https:\/\/override\.example\.test\/healthz/);
  });

  it('reads RELAY_PORT from the restored unit during rollback health checks', () => {
    const fixture = createFixture();
    writeFileSync(
      join(fixture.systemdDir, 'github-app-relay.service'),
      '[Service]\nEnvironment=RELAY_PORT=9123\n'
    );
    const result = runDeploy(fixture, {
      FAKE_EXTERNAL_HEALTH: 'down',
      FAKE_LOOPBACK_BASE: 'http://127.0.0.1:8080',
      FAKE_LOOPBACK_BASE_2: 'http://127.0.0.1:9123',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /External-check rollback restored healthy loopback/);
    const curlLog = readFileSync(join(fixture.stateDir, 'curl.log'), 'utf8');
    assert.match(curlLog, /http:\/\/127\.0\.0\.1:9123\/healthz/);
  });

  it('reports a failed rollback restore separately from a missing backup', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'fail-rollback-restore'), '1');
    const result = runDeploy(fixture, { FAKE_EXTERNAL_HEALTH: 'down' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Failed to restore previous github-app-relay artifacts/);
    assert.doesNotMatch(result.stderr, /No previous artifact or legacy unit found to roll back to/);
  });

  it('uses restored unit defaults instead of deploy overrides during rollback health checks', () => {
    const fixture = createFixture();
    const result = runDeploy(fixture, {
      RELAY_LOOPBACK_HOST: '127.0.0.3',
      RELAY_PORT: '19090',
      FAKE_EXTERNAL_HEALTH: 'down',
      FAKE_LOOPBACK_BASE: 'http://127.0.0.3:19090',
      FAKE_LOOPBACK_BASE_2: 'http://127.0.0.1:8080',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /External-check rollback restored healthy loopback/);
    const curlLog = readFileSync(join(fixture.stateDir, 'curl.log'), 'utf8');
    assert.match(curlLog, /http:\/\/127\.0\.0\.1:8080\/healthz/);
  });

  it('rejects malformed and non-loopback hosts before invoking gcloud', () => {
    const fixture = createFixture();
    const invalidHosts = ['127.0.0.1:8080', '0.0.0.0', '::', '::1::', 'relay.example.test'];
    for (const loopbackHost of invalidHosts) {
      const result = runDeploy(fixture, { RELAY_LOOPBACK_HOST: loopbackHost });
      assert.notEqual(result.status, 0, loopbackHost);
      assert.match(result.stderr, /Invalid loopbackHost/, loopbackHost);
      assert.equal(readLog(fixture), '', loopbackHost);
    }
  });

  it('passes validated SSH/SCP timeout flags and bounds deploy health curls', () => {
    const fixture = createFixture();
    const result = runDeploy(fixture, {
      RELAY_SSH_CONNECT_TIMEOUT: '7',
      RELAY_SSH_SERVER_ALIVE_INTERVAL: '11',
      RELAY_SSH_SERVER_ALIVE_COUNT_MAX: '2',
      RELAY_CURL_CONNECT_TIMEOUT: '4',
    });
    assert.equal(result.status, 0, result.stderr);

    const log = readLog(fixture);
    const sshLines = log.split('\n').filter(line => line.startsWith('gcloud compute ssh'));
    assert.ok(sshLines.length >= 2);
    for (const line of sshLines) {
      assert.match(line, /-o ConnectTimeout=7 -o ServerAliveInterval=11 -o ServerAliveCountMax=2/);
    }
    assert.match(
      log,
      /gcloud compute scp .*--scp-flag=-o --scp-flag=ConnectTimeout=7 --scp-flag=-o --scp-flag=ServerAliveInterval=11 --scp-flag=-o --scp-flag=ServerAliveCountMax=2/
    );

    const curlLog = readFileSync(join(fixture.stateDir, 'curl.log'), 'utf8');
    const loopback = curlLog
      .split('\n')
      .find(line => line.includes('http://127.0.0.1:8080/healthz'));
    const external = curlLog
      .split('\n')
      .find(line => line.includes('https://github-app-relay.kiloapps.io/healthz'));
    const refusal = curlLog
      .split('\n')
      .find(line => line.includes('/sts-github-app/orgs/Other-Org/installation'));
    assert.ok(loopback && external && refusal);
    assert.match(loopback, /--connect-timeout 4 --max-time 3/);
    assert.match(external, /--connect-timeout 4 .*--max-time 10/);
    assert.match(refusal, /--connect-timeout 4 .*--max-time 10/);
  });

  it('rejects non-positive SSH timeout settings before invoking gcloud', () => {
    const fixture = createFixture();
    const result = runDeploy(fixture, { RELAY_SSH_CONNECT_TIMEOUT: '0' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /RELAY_SSH_CONNECT_TIMEOUT must be a positive integer/);
    assert.equal(readLog(fixture), '');
  });

  it('rejects non-positive SSH attempt timeout settings before invoking gcloud', () => {
    const fixture = createFixture();
    const result = runDeploy(fixture, { RELAY_SSH_ATTEMPT_TIMEOUT: '0' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /RELAY_SSH_ATTEMPT_TIMEOUT must be a positive integer/);
    assert.equal(readLog(fixture), '');
  });

  it('retries a stalled SSH apply through a local blackhole listener and recovers', async () => {
    const blackhole = await startBlackholeListener();
    try {
      const fixture = createFixture();
      const started = Date.now();
      const result = runDeploy(fixture, {
        RELAY_SSH_ATTEMPT_TIMEOUT: '1',
        FAULT_STALL_KIND: 'apply',
        FAULT_STALL_COUNT: '1',
        FAULT_STALL_PORT: String(blackhole.port),
      });
      const elapsed = Date.now() - started;
      assert.equal(result.status, 0, result.stderr);
      assert.equal(applyAttempts(fixture), 2);
      assert.match(result.stderr, /SSH to github-relay timed out after 1s \(exit \d+\)/);
      assert.ok(elapsed < 8000, `stalled SSH apply recovery took ${elapsed}ms`);
      assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_DEPLOY_SERVER);
      assert.deepEqual(stagedDirectories(fixture), []);
    } finally {
      await blackhole.close();
    }
  }, 15_000);

  it('retries a stalled SCP through a local blackhole listener and recovers', async () => {
    const blackhole = await startBlackholeListener();
    try {
      const fixture = createFixture();
      const started = Date.now();
      const result = runDeploy(fixture, {
        RELAY_SSH_ATTEMPT_TIMEOUT: '1',
        FAULT_STALL_KIND: 'scp',
        FAULT_STALL_COUNT: '1',
        FAULT_STALL_PORT: String(blackhole.port),
      });
      const elapsed = Date.now() - started;
      assert.equal(result.status, 0, result.stderr);
      assert.equal(applyAttempts(fixture), 1);
      assert.match(result.stderr, /SCP to github-relay timed out after 1s \(exit \d+\)/);
      assert.ok(elapsed < 8000, `stalled SCP recovery took ${elapsed}ms`);
      const scpCalls = readLog(fixture)
        .split('\n')
        .filter(line => line.startsWith('gcloud compute scp'));
      assert.equal(scpCalls.length, 2);
      assert.equal(
        Number(readFileSync(join(fixture.stateDir, 'stall-scp-attempts'), 'utf8').trim()),
        2
      );
      assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_DEPLOY_SERVER);
      assert.deepEqual(stagedDirectories(fixture), []);
    } finally {
      await blackhole.close();
    }
  }, 15_000);

  it('retries a stalled automatic rollback through a local blackhole listener', async () => {
    const blackhole = await startBlackholeListener();
    try {
      const fixture = createFixture();
      const started = Date.now();
      const result = runDeploy(fixture, {
        RELAY_SSH_ATTEMPT_TIMEOUT: '1',
        FAKE_EXTERNAL_HEALTH: 'down',
        FAULT_STALL_KIND: 'rollback',
        FAULT_STALL_COUNT: '1',
        FAULT_STALL_PORT: String(blackhole.port),
      });
      const elapsed = Date.now() - started;
      assert.equal(result.status, 1);
      assert.match(result.stderr, /SSH to github-relay timed out after 1s/);
      assert.match(result.stderr, /rolling back/);
      assert.ok(elapsed < 8000, `stalled rollback recovery took ${elapsed}ms`);
      assert.equal(
        Number(readFileSync(join(fixture.stateDir, 'stall-rollback-attempts'), 'utf8').trim()),
        2
      );
      assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_APP_SERVER);
      assert.equal(
        readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
        DEFAULT_APP_UNIT
      );
      assert.equal(
        readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
        DEFAULT_INITIAL_CADDYFILE
      );
      assert.deepEqual(stagedDirectories(fixture), []);
      assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
    } finally {
      await blackhole.close();
    }
  }, 15_000);

  it('runs guarded rollback when a stalled apply exhausts timeout retries', async () => {
    const blackhole = await startBlackholeListener();
    try {
      const fixture = createFixture();
      const started = Date.now();
      const result = runDeploy(fixture, {
        RELAY_SSH_ATTEMPT_TIMEOUT: '1',
        RELAY_SSH_ATTEMPTS: '2',
        FAULT_STALL_KIND: 'apply',
        FAULT_STALL_COUNT: '2',
        FAULT_STALL_PORT: String(blackhole.port),
      });
      const elapsed = Date.now() - started;
      assert.equal(result.status, 1);
      assert.match(result.stderr, /attempting guarded rollback/);
      assert.match(result.stderr, /SSH to github-relay timed out after 1s/);
      assert.equal(applyAttempts(fixture), 2);
      assert.ok(elapsed < 8000, `exhausted stalled apply took ${elapsed}ms`);
      assert.match(readLog(fixture), /^gcloud compute ssh .*No matching deploy snapshot/m);
      assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_APP_SERVER);
      assert.deepEqual(stagedDirectories(fixture), []);
      assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
    } finally {
      await blackhole.close();
    }
  }, 15_000);

  it('bounds both startup.sh downloads and times out a local blackhole proxy', async () => {
    const root = mkdtempSync(join(tmpdir(), 'relay-deploy-startup-'));
    fixtures.push(root);
    const fakeBin = join(root, 'bin');
    const workdir = join(root, 'work');
    mkdirSync(fakeBin);
    mkdirSync(workdir);
    const caddyLog = join(root, 'caddy-curl.log');
    const nodeLog = join(root, 'node-curl.log');
    writeExecutable(
      join(fakeBin, 'curl'),
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$CURL_LOG"
exit 22
`
    );
    const env = {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      RELAY_CURL_CONNECT_TIMEOUT: '1',
      RELAY_CURL_MAX_TIME: '1',
    };
    const runFetch = (functionName: string, logPath: string) =>
      spawnSync(
        'bash',
        [
          '-c',
          `set -euo pipefail; source "$1"; ${functionName} "$2"`,
          'bash',
          STARTUP_SCRIPT,
          workdir,
        ],
        {
          encoding: 'utf8',
          timeout: SUBPROCESS_TIMEOUT_MS,
          killSignal: 'SIGKILL',
          env: { ...env, CURL_LOG: logPath },
        }
      );

    const caddy = runFetch('fetch_caddy', caddyLog);
    assert.notEqual(caddy.status, 0);
    const caddyCall = readFileSync(caddyLog, 'utf8').trim();
    assert.match(caddyCall, /--connect-timeout 1/);
    assert.match(caddyCall, /--max-time 1/);
    assert.match(caddyCall, /caddy_2\.11\.9_linux_amd64\.tar\.gz/);

    const node = runFetch('fetch_node', nodeLog);
    assert.notEqual(node.status, 0);
    const nodeCall = readFileSync(nodeLog, 'utf8').trim();
    assert.match(nodeCall, /--connect-timeout 1/);
    assert.match(nodeCall, /--max-time 1/);
    assert.match(nodeCall, /node-v24\.24\.0-linux-x64\.tar\.xz/);

    const invalid = spawnSync('bash', ['-c', 'source "$1"', 'bash', STARTUP_SCRIPT], {
      encoding: 'utf8',
      timeout: SUBPROCESS_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      env: { ...process.env, RELAY_CURL_MAX_TIME: '0' },
    });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /RELAY_CURL_MAX_TIME must be a positive integer/);

    const connectTimeout = /--connect-timeout (\d+)/.exec(caddyCall)?.[1];
    const maxTime = /--max-time (\d+)/.exec(caddyCall)?.[1];
    assert.ok(connectTimeout && maxTime);
    const sockets = new Set<Socket>();
    const server = createNetServer(socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('expected a TCP address');
      }
      const started = Date.now();
      const curl = await new Promise<{ status: number | null; stderr: string }>(
        (resolve, reject) => {
          const child = spawn('/usr/bin/curl', [
            '-fsS',
            '--connect-timeout',
            connectTimeout,
            '--max-time',
            maxTime,
            '-o',
            '/dev/null',
            `http://127.0.0.1:${address.port}/stall`,
          ]);
          let stderr = '';
          child.stderr.setEncoding('utf8');
          child.stderr.on('data', chunk => (stderr += chunk));
          child.on('error', reject);
          child.on('close', status => resolve({ status, stderr }));
        }
      );
      const elapsed = Date.now() - started;
      assert.equal(curl.status, 28, curl.stderr);
      assert.ok(elapsed < 5000, `curl blackhole bound took ${elapsed}ms`);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('verifies embedded checksums after a transient stdin-consuming SSH 255', () => {
    const fixture = createFixture();
    const result = runDeploy(fixture, {
      FAULT_APPLY_255_COUNT: '1',
      FAULT_CONSUME_STDIN_ON_255: '1',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(applyAttempts(fixture), 2);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_DEPLOY_SERVER);
    assert.deepEqual(stagedDirectories(fixture), []);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
  });

  it('preserves staging, backups, and Caddy restart semantics across a mid-apply drop', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'drop-restart'), '1');
    const result = runDeploy(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(applyAttempts(fixture), 2);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_DEPLOY_SERVER);
    assert.equal(
      readFileSync(join(fixture.optDir, 'server.mjs.previous'), 'utf8'),
      DEFAULT_APP_SERVER
    );
    assert.equal(
      readFileSync(join(fixture.optDir, 'github-app-relay.service.previous'), 'utf8'),
      DEFAULT_APP_UNIT
    );
    assert.equal(
      readFileSync(join(fixture.optDir, 'Caddyfile.previous'), 'utf8'),
      DEFAULT_INITIAL_CADDYFILE
    );
    assert.equal(
      readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
      DEFAULT_DEPLOY_CADDYFILE
    );
    assert.equal(readFileSync(join(fixture.stateDir, 'caddy-action'), 'utf8'), 'restart\n');
    assert.deepEqual(stagedDirectories(fixture), []);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
  });

  it('rolls back to the pre-deploy snapshot after a mid-apply drop and failed retry', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'drop-restart'), '1');
    const result = runDeploy(fixture, { FAKE_LOOPBACK_NEW: '500' });
    assert.equal(result.status, 1);
    assert.equal(applyAttempts(fixture), 2);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_APP_SERVER);
    assert.equal(
      readFileSync(join(fixture.optDir, 'server.mjs.previous'), 'utf8'),
      DEFAULT_APP_SERVER
    );
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
      DEFAULT_APP_UNIT
    );
    assert.equal(
      readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
      DEFAULT_INITIAL_CADDYFILE
    );
    assert.deepEqual(stagedDirectories(fixture), []);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
  });

  it('runs guarded rollback when exhausted apply SSH 255 matches the deploy snapshot', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'drop-restart'), '1');
    const result = runDeploy(fixture, { FAULT_FAIL_RETRY_AFTER_DROP: '1' });
    assert.equal(result.status, 1);
    assert.equal(applyAttempts(fixture), 2);
    assert.match(result.stderr, /attempting guarded rollback/);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_APP_SERVER);
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
      DEFAULT_APP_UNIT
    );
    assert.equal(
      readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
      DEFAULT_INITIAL_CADDYFILE
    );
    const rollbackLines = readLog(fixture)
      .split('\n')
      .filter(line => line.includes('server.mjs.rollback') && !line.includes('install_atomic'));
    assert.ok(rollbackLines.length >= 1);
    assert.deepEqual(stagedDirectories(fixture), []);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
  });

  it('skips rollback when the VM snapshot marker belongs to another deploy', () => {
    const fixture = createFixture();
    const stale = 'console.log("stale-rollback");\n';
    writeFileSync(join(fixture.optDir, 'server.mjs.previous'), stale);
    writeFileSync(
      join(fixture.optDir, 'github-app-relay.service.previous'),
      '[Unit]\nDescription=stale\n'
    );
    writeFileSync(join(fixture.optDir, 'Caddyfile.previous'), 'stale-caddyfile\n');
    writeFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'other-deploy\n');
    const result = runDeploy(fixture, { FAULT_APPLY_255_COUNT: '2' });
    assert.equal(result.status, 1);
    assert.equal(applyAttempts(fixture), 2);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_APP_SERVER);
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
      DEFAULT_APP_UNIT
    );
    assert.equal(
      readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
      DEFAULT_INITIAL_CADDYFILE
    );
    assert.equal(
      readFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'utf8'),
      'other-deploy\n'
    );
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('cleans staging on a remote validation failure', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'fail-startup'), '1');
    const result = runDeploy(fixture);
    assert.equal(result.status, 1);
    assert.equal(applyAttempts(fixture), 1);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_APP_SERVER);
    assert.deepEqual(stagedDirectories(fixture), []);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
  });

  it('rolls back a partial apply when validation fails on a retry', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'drop-restart'), '1');
    writeFileSync(join(fixture.stateDir, 'fail-validation-on-retry'), '1');
    const result = runDeploy(fixture);
    assert.equal(result.status, 1);
    assert.equal(applyAttempts(fixture), 2);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_APP_SERVER);
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
      DEFAULT_APP_UNIT
    );
    assert.equal(
      readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
      DEFAULT_INITIAL_CADDYFILE
    );
    assert.deepEqual(stagedDirectories(fixture), []);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
  });

  it('preserves another deploy snapshot marker during failed apply cleanup', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'overwrite-marker-on-restart'), '1');
    const result = runDeploy(fixture, { FAKE_LOOPBACK_NEW: '500' });
    assert.equal(result.status, 1);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_APP_SERVER);
    assert.equal(
      readFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'utf8'),
      'other-deploy\n'
    );
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('preserves another deploy snapshot marker during rollback cleanup', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'overwrite-marker-on-second-restart'), '1');
    const result = runDeploy(fixture, { FAKE_EXTERNAL_HEALTH: 'down' });
    assert.equal(result.status, 1);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_APP_SERVER);
    assert.equal(
      readFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'utf8'),
      'other-deploy\n'
    );
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('keeps the legacy unit and backup when the marker changes before finalize', () => {
    const fixture = createFixture();
    const legacyUnit = '[Unit]\nDescription=legacy-relay\n';
    writeFileSync(join(fixture.systemdDir, 'github-relay.service'), legacyUnit);
    writeFileSync(join(fixture.stateDir, 'active-github-relay'), '1');
    writeFileSync(join(fixture.stateDir, 'enabled-github-relay'), '1');
    writeFileSync(join(fixture.stateDir, 'overwrite-marker-before-finalize'), '1');
    const result = runDeploy(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'github-relay.service'), 'utf8'),
      legacyUnit
    );
    assert.ok(existsSync(join(fixture.optDir, 'legacy-github-relay.service.backup')));
    assert.equal(
      readFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'utf8'),
      'other-deploy\n'
    );
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('does not let startup.sh consume the locked deploy script from stdin', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'consume-stdin-during-startup'), '1');
    const result = runDeploy(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_DEPLOY_SERVER);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('leaves no stale snapshot marker when finalize fails after removing the legacy unit', () => {
    const fixture = createFixture();
    const legacyUnit = '[Unit]\nDescription=legacy-github-relay\n';
    rmSync(join(fixture.optDir, 'server.mjs'));
    rmSync(join(fixture.systemdDir, 'github-app-relay.service'));
    writeFileSync(join(fixture.systemdDir, 'github-relay.service'), legacyUnit);
    writeFileSync(join(fixture.stateDir, 'fail-daemon-reload-after-legacy-remove'), '1');

    const failed = runDeploy(fixture);
    assert.equal(failed.status, 1);
    assert.equal(existsSync(join(fixture.systemdDir, 'github-relay.service')), false);
    assert.equal(existsSync(join(fixture.optDir, 'legacy-github-relay.service.backup')), false);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);

    rmSync(join(fixture.stateDir, 'fail-daemon-reload-after-legacy-remove'));
    const recovered = runDeploy(fixture);
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_DEPLOY_SERVER);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('cleans staging after a checksum mismatch on the VM', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'corrupt-scp'), '1');
    const result = runDeploy(fixture);
    assert.equal(result.status, 1);
    assert.equal(applyAttempts(fixture), 1);
    assert.match(result.stderr, /sha256|FAILED|checksum/i);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_APP_SERVER);
    assert.deepEqual(stagedDirectories(fixture), []);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
  });

  it('copies one deploy archive without a pre-copy SSH session and removes it on remote failure', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'fail-startup'), '1');
    const result = runDeploy(fixture);
    assert.equal(result.status, 1);
    const log = readLog(fixture);
    const scpLines = log.split('\n').filter(line => line.startsWith('gcloud compute scp'));
    assert.equal(scpLines.length, 1);
    assert.match(scpLines[0], /github-app-relay-deploy-[^/ ]+\.tar\.gz github-relay:$/);
    const sshLines = log.split('\n').filter(line => line.startsWith('gcloud compute ssh'));
    assert.equal(sshLines.length, 1);
    assert.match(sshLines[0], /tar --no-same-owner -xzf/);
    assert.match(sshLines[0], /sha256sum --check --strict/);
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('cleans staging when SCP exhausts retries with a transport failure', () => {
    const fixture = createFixture();
    const result = runDeploy(fixture, { FAULT_SCP_255: '1' });
    assert.equal(result.status, 255);
    assert.equal(applyAttempts(fixture), 0);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_APP_SERVER);
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  const nodePinDriftCases: Array<[string, string, (text: string) => string, RegExp]> = [
    [
      'drifted NODE_VERSION',
      'services/github-app-relay/deploy/startup.sh',
      (text: string) => text.replace(/^NODE_VERSION=.*$/m, 'NODE_VERSION=24.23.0'),
      /NODE_VERSION/,
    ],
    [
      'drifted NODE_SHA256',
      'services/github-app-relay/deploy/startup.sh',
      (text: string) => text.replace(/^NODE_SHA256=.*$/m, `NODE_SHA256=${'0'.repeat(64)}`),
      /NODE_SHA256/,
    ],
    [
      'single-quoted unexpanded NODE_TARBALL',
      'services/github-app-relay/deploy/startup.sh',
      (text: string) =>
        text.replace(
          /^NODE_TARBALL=.*$/m,
          `NODE_TARBALL='node-v\${NODE_VERSION}-linux-x64.tar.xz'`
        ),
      /NODE_TARBALL/,
    ],
    [
      'duplicate NODE_VERSION assignment',
      'services/github-app-relay/deploy/startup.sh',
      (text: string) => `${text}\nNODE_VERSION=24.24.0\n`,
      /exactly one NODE_VERSION/,
    ],
    ['invalid .nvmrc', '.nvmrc', () => '24.24\n', /strict X\.Y\.Z/],
    [
      'missing checksum',
      '.github/actions/pnpm-store/node-cache/checksums.json',
      () => '{}\n',
      /checksums\.json/,
    ],
    [
      'drifted build target',
      'services/github-app-relay/package.json',
      (text: string) => text.replace('--target=node24', '--target=node22'),
      /--target=node22/,
    ],
    [
      'missing build target',
      'services/github-app-relay/package.json',
      (text: string) => text.replace(' --target=node24', ''),
      /exactly one --target/,
    ],
    [
      'duplicate build target',
      'services/github-app-relay/package.json',
      (text: string) => text.replace('--target=node24', '--target=node24 --target=node24'),
      /exactly one --target/,
    ],
  ];
  it.each(nodePinDriftCases)(
    'rejects %s before contacting the VM',
    (_name, relativePath, mutate, expectedError) => {
      const fixture = createFixture();
      const targetPath = join(fixture.root, relativePath);
      writeFileSync(targetPath, mutate(readFileSync(targetPath, 'utf8')));
      const result = runDeploy(fixture);
      assert.equal(result.status, 1);
      assert.match(result.stderr, expectedError);
      assert.equal(readLog(fixture), '');
      assert.deepEqual(stagedDirectories(fixture), []);
    }
  );

  it('accepts a compatible Node.js patch bump when all pins match .nvmrc', () => {
    const fixture = createFixture();
    const version = '24.25.1';
    const tarball = `node-v${version}-linux-x64.tar.xz`;
    const digest = 'a'.repeat(64);
    writeFileSync(join(fixture.root, '.nvmrc'), `${version}\n`);
    const checksumsPath = join(
      fixture.root,
      '.github/actions/pnpm-store/node-cache/checksums.json'
    );
    const checksums = JSON.parse(readFileSync(checksumsPath, 'utf8'));
    checksums[tarball] = digest;
    writeFileSync(checksumsPath, `${JSON.stringify(checksums, null, 2)}\n`);
    const startupPath = join(fixture.root, 'services/github-app-relay/deploy/startup.sh');
    writeFileSync(
      startupPath,
      readFileSync(startupPath, 'utf8')
        .replace(/^NODE_VERSION=.*$/m, `NODE_VERSION=${version}`)
        .replace(/^NODE_SHA256=.*$/m, `NODE_SHA256=${digest}`)
    );
    const result = runDeploy(fixture);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /GitHub App relay deployed and verified/);
  });

  it('cleans staging and marker when Caddy restore fails after validation failure', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'fail-startup'), '1');
    writeFileSync(join(fixture.stateDir, 'fail-caddy-restart'), '1');
    const result = runDeploy(fixture);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Failed to restore Caddy/);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_APP_SERVER);
    assert.deepEqual(stagedDirectories(fixture), []);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
  });

  for (const [label, marker] of [
    ['foreign', 'crashed-deploy\n'],
    ['empty', ''],
    ['truncated', 'crashed'],
  ] as const) {
    it(`recovers a ${label} snapshot marker on failed deploy without overwriting known-good backups`, () => {
      const fixture = createFixture();
      const knownGoodServer = 'console.log("known-good-app");\n';
      const knownGoodUnit = '[Unit]\nDescription=known-good-app\n';
      const knownGoodCaddyfile = 'known-good-caddyfile\n';
      const knownGoodCaddyUnit = '[Unit]\nDescription=known-good-caddy\n';
      writeFileSync(join(fixture.optDir, 'server.mjs.previous'), knownGoodServer);
      writeFileSync(join(fixture.optDir, 'github-app-relay.service.previous'), knownGoodUnit);
      writeFileSync(join(fixture.optDir, 'Caddyfile.previous'), knownGoodCaddyfile);
      writeFileSync(join(fixture.optDir, 'caddy.service.previous'), knownGoodCaddyUnit);
      writeFileSync(join(fixture.optDir, '.deploy-snapshot-id'), marker);
      writeFileSync(join(fixture.optDir, 'server.mjs'), 'console.log("half-applied");\n');
      writeFileSync(
        join(fixture.systemdDir, 'github-app-relay.service'),
        '[Unit]\nDescription=half-applied\n'
      );
      writeFileSync(join(fixture.systemdDir, 'caddy.service'), '[Unit]\nDescription=half-caddy\n');
      writeFileSync(join(fixture.caddyDir, 'Caddyfile'), 'half-applied-caddyfile\n');

      const result = runDeploy(fixture, {
        FAKE_LOOPBACK_NEW: 'ok',
        FAKE_EXTERNAL_HEALTH: 'down',
      });

      assert.equal(result.status, 1);
      assert.match(result.stderr, /External-check rollback restored healthy loopback/);
      assert.equal(
        readFileSync(join(fixture.optDir, 'server.mjs.previous'), 'utf8'),
        knownGoodServer
      );
      assert.equal(
        readFileSync(join(fixture.optDir, 'github-app-relay.service.previous'), 'utf8'),
        knownGoodUnit
      );
      assert.equal(
        readFileSync(join(fixture.optDir, 'Caddyfile.previous'), 'utf8'),
        knownGoodCaddyfile
      );
      assert.equal(
        readFileSync(join(fixture.optDir, 'caddy.service.previous'), 'utf8'),
        knownGoodCaddyUnit
      );
      assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), knownGoodServer);
      assert.equal(
        readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
        knownGoodUnit
      );
      assert.equal(readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'), knownGoodCaddyfile);
      assert.equal(
        readFileSync(join(fixture.systemdDir, 'caddy.service'), 'utf8'),
        knownGoodCaddyUnit
      );
      assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
      assert.deepEqual(stagedDirectories(fixture), []);
    });
  }

  it('recovers a first-deploy crash snapshot without Caddyfile.previous', () => {
    const fixture = createFixture();
    const knownGoodServer = 'console.log("known-good-app");\n';
    const knownGoodUnit = '[Unit]\nDescription=known-good-app\n';
    writeFileSync(join(fixture.optDir, 'server.mjs.previous'), knownGoodServer);
    writeFileSync(join(fixture.optDir, 'github-app-relay.service.previous'), knownGoodUnit);
    writeFileSync(join(fixture.optDir, 'caddy.service.was-absent'), '');
    writeFileSync(join(fixture.optDir, 'Caddyfile.was-absent'), '');
    rmSync(join(fixture.systemdDir, 'caddy.service'));
    rmSync(join(fixture.caddyDir, 'Caddyfile'));
    writeFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'crashed-deploy\n');
    writeFileSync(join(fixture.optDir, 'server.mjs'), 'console.log("half-applied");\n');
    writeFileSync(
      join(fixture.systemdDir, 'github-app-relay.service'),
      '[Unit]\nDescription=half-applied\n'
    );
    writeFileSync(join(fixture.caddyDir, 'Caddyfile'), 'half-applied-caddyfile\n');

    const result = runDeploy(fixture);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(join(fixture.optDir, 'server.mjs.previous'), 'utf8'),
      knownGoodServer
    );
    assert.equal(
      readFileSync(join(fixture.optDir, 'github-app-relay.service.previous'), 'utf8'),
      knownGoodUnit
    );
    assert.equal(existsSync(join(fixture.optDir, 'Caddyfile.previous')), false);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_DEPLOY_SERVER);
    assert.equal(
      readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
      DEFAULT_DEPLOY_CADDYFILE
    );
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('recovers a truly blank first-deploy crash snapshot', () => {
    const fixture = createFixture();
    rmSync(join(fixture.optDir, 'server.mjs'));
    rmSync(join(fixture.systemdDir, 'github-app-relay.service'));
    rmSync(join(fixture.systemdDir, 'caddy.service'));
    rmSync(join(fixture.caddyDir, 'Caddyfile'));
    for (const marker of [
      'server.mjs.was-absent',
      'github-app-relay.service.was-absent',
      'caddy.service.was-absent',
      'Caddyfile.was-absent',
    ]) {
      writeFileSync(join(fixture.optDir, marker), '');
    }
    writeFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'crashed-deploy\n');
    writeFileSync(join(fixture.optDir, 'server.mjs'), 'console.log("half-applied");\n');
    writeFileSync(
      join(fixture.systemdDir, 'github-app-relay.service'),
      '[Unit]\nDescription=half-applied\n'
    );
    writeFileSync(join(fixture.caddyDir, 'Caddyfile'), 'half-applied-caddyfile\n');

    const result = runDeploy(fixture);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_DEPLOY_SERVER);
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
      DEFAULT_DEPLOY_UNIT
    );
    assert.equal(
      readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
      DEFAULT_DEPLOY_CADDYFILE
    );
    assert.equal(existsSync(join(fixture.optDir, 'server.mjs.previous')), false);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('recovers a legacy absent-Caddyfile crash snapshot from the previous deploy script', () => {
    const fixture = createFixture();
    rmSync(join(fixture.optDir, 'server.mjs'));
    rmSync(join(fixture.systemdDir, 'github-app-relay.service'));
    rmSync(join(fixture.caddyDir, 'Caddyfile'));
    writeFileSync(
      join(fixture.optDir, 'caddy.service.previous'),
      '[Unit]\nDescription=old-caddy\n'
    );
    writeFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'crashed-deploy\n');
    writeFileSync(join(fixture.optDir, 'server.mjs'), 'console.log("half-applied");\n');
    writeFileSync(
      join(fixture.systemdDir, 'github-app-relay.service'),
      '[Unit]\nDescription=half-applied\n'
    );
    writeFileSync(join(fixture.caddyDir, 'Caddyfile'), 'half-applied-caddyfile\n');

    const result = runDeploy(fixture);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_DEPLOY_SERVER);
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
      DEFAULT_DEPLOY_UNIT
    );
    assert.equal(
      readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
      DEFAULT_DEPLOY_CADDYFILE
    );
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('recovers a legacy truly blank first-deploy crash snapshot without absence markers', () => {
    const fixture = createFixture();
    rmSync(join(fixture.optDir, 'server.mjs'));
    rmSync(join(fixture.systemdDir, 'github-app-relay.service'));
    rmSync(join(fixture.systemdDir, 'caddy.service'));
    rmSync(join(fixture.caddyDir, 'Caddyfile'));
    writeFileSync(join(fixture.optDir, 'caddy.service.was-absent'), '');
    writeFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'crashed-deploy\n');
    writeFileSync(join(fixture.optDir, 'server.mjs'), 'console.log("half-applied");\n');
    writeFileSync(
      join(fixture.systemdDir, 'github-app-relay.service'),
      '[Unit]\nDescription=half-applied\n'
    );
    writeFileSync(join(fixture.caddyDir, 'Caddyfile'), 'half-applied-caddyfile\n');

    const result = runDeploy(fixture);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_DEPLOY_SERVER);
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
      DEFAULT_DEPLOY_UNIT
    );
    assert.equal(
      readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
      DEFAULT_DEPLOY_CADDYFILE
    );
    assert.equal(existsSync(join(fixture.optDir, 'server.mjs.previous')), false);
    assert.equal(existsSync(join(fixture.optDir, 'server.mjs.was-absent')), true);
    assert.equal(existsSync(join(fixture.optDir, 'github-app-relay.service.was-absent')), true);
    assert.equal(existsSync(join(fixture.optDir, 'Caddyfile.was-absent')), true);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('recovers when a legacy marker migration is interrupted after the first absence marker', () => {
    const fixture = createFixture();
    rmSync(join(fixture.optDir, 'server.mjs'));
    rmSync(join(fixture.systemdDir, 'github-app-relay.service'));
    rmSync(join(fixture.systemdDir, 'caddy.service'));
    rmSync(join(fixture.caddyDir, 'Caddyfile'));
    writeFileSync(join(fixture.optDir, 'caddy.service.was-absent'), '');
    writeFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'crashed-deploy\n');
    writeFileSync(join(fixture.optDir, 'server.mjs'), 'console.log("half-applied");\n');
    writeFileSync(
      join(fixture.systemdDir, 'github-app-relay.service'),
      '[Unit]\nDescription=half-applied\n'
    );
    writeFileSync(join(fixture.caddyDir, 'Caddyfile'), 'half-applied-caddyfile\n');
    writeFileSync(join(fixture.stateDir, 'drop-legacy-adoption'), '1');

    const interrupted = runDeploy(fixture, { RELAY_SSH_ATTEMPTS: '1' });
    assert.equal(interrupted.status, 1);
    assert.equal(existsSync(join(fixture.optDir, 'Caddyfile.was-absent')), true);
    assert.equal(existsSync(join(fixture.optDir, 'server.mjs.was-absent')), false);
    assert.equal(existsSync(join(fixture.optDir, 'github-app-relay.service.was-absent')), false);
    assert.equal(
      readFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'utf8'),
      'crashed-deploy\n'
    );

    const recovered = runDeploy(fixture);

    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_DEPLOY_SERVER);
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
      DEFAULT_DEPLOY_UNIT
    );
    assert.equal(
      readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
      DEFAULT_DEPLOY_CADDYFILE
    );
    assert.equal(existsSync(join(fixture.optDir, 'server.mjs.was-absent')), true);
    assert.equal(existsSync(join(fixture.optDir, 'github-app-relay.service.was-absent')), true);
    assert.equal(existsSync(join(fixture.optDir, 'Caddyfile.was-absent')), true);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-legacy-adoption')), false);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('recovers a legacy absent-Caddyfile snapshot with existing app backups', () => {
    const fixture = createFixture();
    const knownGoodServer = 'console.log("known-good-app");\n';
    const knownGoodUnit = '[Unit]\nDescription=known-good-app\n';
    const knownGoodCaddyUnit = '[Unit]\nDescription=known-good-caddy\n';
    writeFileSync(join(fixture.optDir, 'server.mjs.previous'), knownGoodServer);
    writeFileSync(join(fixture.optDir, 'github-app-relay.service.previous'), knownGoodUnit);
    writeFileSync(join(fixture.optDir, 'caddy.service.previous'), knownGoodCaddyUnit);
    writeFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'crashed-deploy\n');
    writeFileSync(join(fixture.optDir, 'server.mjs'), 'console.log("half-applied");\n');
    writeFileSync(
      join(fixture.systemdDir, 'github-app-relay.service'),
      '[Unit]\nDescription=half-applied\n'
    );
    writeFileSync(join(fixture.systemdDir, 'caddy.service'), '[Unit]\nDescription=half-caddy\n');
    rmSync(join(fixture.caddyDir, 'Caddyfile'));

    const result = runDeploy(fixture, { FAKE_EXTERNAL_HEALTH: 'down' });

    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /External-check rollback restored healthy loopback/);
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), knownGoodServer);
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
      knownGoodUnit
    );
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'caddy.service'), 'utf8'),
      knownGoodCaddyUnit
    );
    assert.equal(existsSync(join(fixture.caddyDir, 'Caddyfile')), false);
    assert.equal(existsSync(join(fixture.optDir, 'Caddyfile.was-absent')), true);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('removes first-deploy artifacts when external verification fails on a blank host', () => {
    const fixture = createFixture();
    rmSync(join(fixture.optDir, 'server.mjs'));
    rmSync(join(fixture.systemdDir, 'github-app-relay.service'));
    rmSync(join(fixture.systemdDir, 'caddy.service'));
    rmSync(join(fixture.caddyDir, 'Caddyfile'));

    const result = runDeploy(fixture, { FAKE_EXTERNAL_HEALTH: 'down' });

    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stderr,
      /External-check rollback removed first-deploy github-app-relay artifacts/
    );
    assert.equal(existsSync(join(fixture.optDir, 'server.mjs')), false);
    assert.equal(existsSync(join(fixture.systemdDir, 'github-app-relay.service')), false);
    assert.equal(existsSync(join(fixture.systemdDir, 'caddy.service')), false);
    assert.equal(existsSync(join(fixture.caddyDir, 'Caddyfile')), false);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('rolls back a resumed blank first-deploy snapshot to absent artifacts when validation fails', () => {
    const fixture = createFixture();
    rmSync(join(fixture.optDir, 'server.mjs'));
    rmSync(join(fixture.systemdDir, 'github-app-relay.service'));
    rmSync(join(fixture.systemdDir, 'caddy.service'));
    rmSync(join(fixture.caddyDir, 'Caddyfile'));
    for (const marker of [
      'server.mjs.was-absent',
      'github-app-relay.service.was-absent',
      'caddy.service.was-absent',
      'Caddyfile.was-absent',
    ]) {
      writeFileSync(join(fixture.optDir, marker), '');
    }
    writeFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'crashed-deploy\n');
    writeFileSync(join(fixture.optDir, 'server.mjs'), 'console.log("half-applied");\n');
    writeFileSync(
      join(fixture.systemdDir, 'github-app-relay.service'),
      '[Unit]\nDescription=half-applied\n'
    );
    writeFileSync(join(fixture.caddyDir, 'Caddyfile'), 'half-applied-caddyfile\n');
    writeFileSync(join(fixture.stateDir, 'fail-startup'), '1');

    const result = runDeploy(fixture);

    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stderr,
      /Rollback succeeded: removed first-deploy github-app-relay artifacts/
    );
    assert.equal(existsSync(join(fixture.optDir, 'server.mjs')), false);
    assert.equal(existsSync(join(fixture.systemdDir, 'github-app-relay.service')), false);
    assert.equal(existsSync(join(fixture.systemdDir, 'caddy.service')), false);
    assert.equal(existsSync(join(fixture.caddyDir, 'Caddyfile')), false);
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('clears the marker and preserves known-good backups on a healthy deploy after a crash', () => {
    const fixture = createFixture();
    const knownGoodServer = 'console.log("known-good-app");\n';
    const knownGoodUnit = '[Unit]\nDescription=known-good-app\n';
    const knownGoodCaddyfile = 'known-good-caddyfile\n';
    const knownGoodCaddyUnit = '[Unit]\nDescription=known-good-caddy\n';
    writeFileSync(join(fixture.optDir, 'server.mjs.previous'), knownGoodServer);
    writeFileSync(join(fixture.optDir, 'github-app-relay.service.previous'), knownGoodUnit);
    writeFileSync(join(fixture.optDir, 'Caddyfile.previous'), knownGoodCaddyfile);
    writeFileSync(join(fixture.optDir, 'caddy.service.previous'), knownGoodCaddyUnit);
    writeFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'crashed-deploy\n');
    writeFileSync(join(fixture.optDir, 'server.mjs'), 'console.log("half-applied");\n');
    writeFileSync(join(fixture.systemdDir, 'caddy.service'), '[Unit]\nDescription=half-caddy\n');
    writeFileSync(join(fixture.caddyDir, 'Caddyfile'), 'half-applied-caddyfile\n');

    const result = runDeploy(fixture);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(join(fixture.optDir, 'server.mjs.previous'), 'utf8'),
      knownGoodServer
    );
    assert.equal(
      readFileSync(join(fixture.optDir, 'github-app-relay.service.previous'), 'utf8'),
      knownGoodUnit
    );
    assert.equal(
      readFileSync(join(fixture.optDir, 'Caddyfile.previous'), 'utf8'),
      knownGoodCaddyfile
    );
    assert.equal(
      readFileSync(join(fixture.optDir, 'caddy.service.previous'), 'utf8'),
      knownGoodCaddyUnit
    );
    assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_DEPLOY_SERVER);
    assert.equal(
      readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
      DEFAULT_DEPLOY_UNIT
    );
    assert.equal(
      readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'),
      DEFAULT_DEPLOY_CADDYFILE
    );
    assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), false);
    assert.deepEqual(stagedDirectories(fixture), []);
  });

  it('fails closed on an incomplete foreign snapshot without modifying state', () => {
    const cases: Array<(fixture: Fixture) => void> = [
      fixture => {
        // Half-pair: server.mjs.previous exists without the matching unit backup.
        writeFileSync(join(fixture.optDir, 'server.mjs.previous'), 'known-good-server\n');
        writeFileSync(join(fixture.optDir, 'Caddyfile.previous'), 'known-good-caddyfile\n');
        writeFileSync(join(fixture.optDir, 'caddy.service.previous'), 'known-good-caddy\n');
      },
      fixture => {
        // New-format Caddyfile absence marker with missing app backups/markers.
        writeFileSync(join(fixture.optDir, 'caddy.service.was-absent'), '');
        writeFileSync(join(fixture.optDir, 'Caddyfile.was-absent'), '');
      },
      fixture => {
        // New-format Caddyfile backup with missing app backups/markers.
        writeFileSync(join(fixture.optDir, 'caddy.service.was-absent'), '');
        writeFileSync(join(fixture.optDir, 'Caddyfile.previous'), 'known-good-caddyfile\n');
      },
      fixture => {
        // Contradictory server backup and absence marker.
        writeFileSync(join(fixture.optDir, 'server.mjs.previous'), 'known-good-server\n');
        writeFileSync(join(fixture.optDir, 'server.mjs.was-absent'), '');
        writeFileSync(
          join(fixture.optDir, 'github-app-relay.service.previous'),
          'known-good-unit\n'
        );
        writeFileSync(join(fixture.optDir, 'Caddyfile.previous'), 'known-good-caddyfile\n');
        writeFileSync(join(fixture.optDir, 'caddy.service.previous'), 'known-good-caddy\n');
      },
      fixture => {
        // Asymmetric app absence markers.
        writeFileSync(join(fixture.optDir, 'server.mjs.was-absent'), '');
        writeFileSync(
          join(fixture.optDir, 'github-app-relay.service.previous'),
          'known-good-unit\n'
        );
        writeFileSync(join(fixture.optDir, 'Caddyfile.was-absent'), '');
        writeFileSync(join(fixture.optDir, 'caddy.service.was-absent'), '');
      },
      fixture => {
        // Contradictory Caddyfile backup and absence marker.
        writeFileSync(join(fixture.optDir, 'server.mjs.previous'), 'known-good-server\n');
        writeFileSync(
          join(fixture.optDir, 'github-app-relay.service.previous'),
          'known-good-unit\n'
        );
        writeFileSync(join(fixture.optDir, 'Caddyfile.previous'), 'known-good-caddyfile\n');
        writeFileSync(join(fixture.optDir, 'Caddyfile.was-absent'), '');
        writeFileSync(join(fixture.optDir, 'caddy.service.previous'), 'known-good-caddy\n');
      },
      fixture => {
        // Both caddy backup and was-absent marker exist.
        writeFileSync(join(fixture.optDir, 'server.mjs.previous'), 'known-good-server\n');
        writeFileSync(
          join(fixture.optDir, 'github-app-relay.service.previous'),
          'known-good-unit\n'
        );
        writeFileSync(join(fixture.optDir, 'Caddyfile.previous'), 'known-good-caddyfile\n');
        writeFileSync(join(fixture.optDir, 'caddy.service.previous'), 'known-good-caddy\n');
        writeFileSync(join(fixture.optDir, 'caddy.service.was-absent'), '');
      },
      fixture => {
        // Neither caddy backup nor was-absent marker exists.
        writeFileSync(join(fixture.optDir, 'server.mjs.previous'), 'known-good-server\n');
        writeFileSync(
          join(fixture.optDir, 'github-app-relay.service.previous'),
          'known-good-unit\n'
        );
        writeFileSync(join(fixture.optDir, 'Caddyfile.previous'), 'known-good-caddyfile\n');
      },
      fixture => {
        // Inverse half-pair: relay unit backup exists without server.mjs.previous.
        writeFileSync(
          join(fixture.optDir, 'github-app-relay.service.previous'),
          'known-good-unit\n'
        );
        writeFileSync(join(fixture.optDir, 'Caddyfile.previous'), 'known-good-caddyfile\n');
        writeFileSync(join(fixture.optDir, 'caddy.service.previous'), 'known-good-caddy\n');
      },
      fixture => {
        // No relay app backup pair and no legacy unit backup.
        writeFileSync(join(fixture.optDir, 'Caddyfile.previous'), 'known-good-caddyfile\n');
        writeFileSync(join(fixture.optDir, 'caddy.service.previous'), 'known-good-caddy\n');
      },
    ];
    for (const seed of cases) {
      const fixture = createFixture();
      seed(fixture);
      writeFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'crashed-deploy\n');
      writeFileSync(join(fixture.optDir, 'server.mjs'), 'live-server\n');
      writeFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'live-relay-unit\n');
      writeFileSync(join(fixture.caddyDir, 'Caddyfile'), 'live-caddyfile\n');
      const before = Object.fromEntries(
        readdirSync(fixture.optDir)
          .filter(name => name !== '.deploy.lock')
          .map(name => [name, readFileSync(join(fixture.optDir, name), 'utf8')])
      );

      const result = runDeploy(fixture);

      assert.equal(result.status, 1);
      assert.match(result.stderr, /incomplete or inconsistent/);
      const after = Object.fromEntries(
        readdirSync(fixture.optDir)
          .filter(name => name !== '.deploy.lock')
          .map(name => [name, readFileSync(join(fixture.optDir, name), 'utf8')])
      );
      assert.deepEqual(after, before);
      assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), 'live-server\n');
      assert.equal(
        readFileSync(join(fixture.systemdDir, 'github-app-relay.service'), 'utf8'),
        'live-relay-unit\n'
      );
      assert.equal(readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'), 'live-caddyfile\n');
      assert.equal(
        readFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'utf8'),
        'crashed-deploy\n'
      );
      assert.deepEqual(stagedDirectories(fixture), []);
    }
  });

  it('fails fast without mutating backups, live files, or marker when the VM deploy lock is held', async () => {
    const fixture = createFixture();
    const knownGoodServer = 'known-good-server\n';
    writeFileSync(join(fixture.optDir, 'server.mjs.previous'), knownGoodServer);
    writeFileSync(join(fixture.optDir, '.deploy-snapshot-id'), 'crashed-deploy\n');
    writeFileSync(join(fixture.optDir, 'server.mjs'), 'live-server\n');
    writeFileSync(join(fixture.caddyDir, 'Caddyfile'), 'live-caddyfile\n');
    const before = Object.fromEntries(
      readdirSync(fixture.optDir)
        .filter(name => name !== '.deploy.lock')
        .map(name => [name, readFileSync(join(fixture.optDir, name), 'utf8')])
    );
    const lockPath = join(fixture.optDir, '.deploy.lock');
    const readyPath = join(fixture.stateDir, 'lock-ready');
    const holder = spawn(
      'bash',
      [
        '-c',
        'exec flock "$1" bash -c \'touch "$1" && sleep 30\' bash "$2"',
        'bash',
        lockPath,
        readyPath,
      ],
      { stdio: 'ignore', detached: true }
    );
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(readyPath)) {
        if (Date.now() > deadline) throw new Error('timed out waiting for deploy lock holder');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const result = runDeploy(fixture);
      assert.equal(result.status, 75, result.stderr);
      assert.match(result.stderr, /deploy lock is held by another deploy/);
      const after = Object.fromEntries(
        readdirSync(fixture.optDir)
          .filter(name => name !== '.deploy.lock')
          .map(name => [name, readFileSync(join(fixture.optDir, name), 'utf8')])
      );
      assert.deepEqual(after, before);
      assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), 'live-server\n');
      assert.equal(readFileSync(join(fixture.caddyDir, 'Caddyfile'), 'utf8'), 'live-caddyfile\n');
      // No staging exists yet, so contention removes this deploy's own archive.
      assert.deepEqual(stagedDirectories(fixture), []);
    } finally {
      if (holder.pid !== undefined) {
        try {
          process.kill(-holder.pid, 'SIGKILL');
        } catch {
          // The holder process group may already have exited.
        }
      }
      if (holder.exitCode === null && holder.signalCode === null) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(done, 1000);
          function done() {
            clearTimeout(timer);
            holder.off('close', done);
            resolve();
          }
          holder.once('close', done);
        });
      }
    }
  });

  it('preserves staging for a same-stage retry that hits lock contention', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'hold-lock-first-apply'), '1');
    try {
      const result = runDeploy(fixture);
      assert.equal(result.status, 75, result.stderr);
      assert.equal(applyAttempts(fixture), 2);
      const stageDirs = stagedDirectories(fixture).filter(name => !name.endsWith('.tar.gz'));
      assert.equal(stageDirs.length, 1);
      assert.equal(
        readFileSync(join(fixture.vmHome, stageDirs[0], 'active-holder'), 'utf8'),
        'holder-owned\n'
      );
    } finally {
      stopLockHolder(fixture, 'same-stage');
    }
  });

  it('fails rollback without mutating live state when the VM deploy lock is held', () => {
    const fixture = createFixture();
    writeFileSync(join(fixture.stateDir, 'lock-before-rollback'), '1');
    try {
      const result = runDeploy(fixture, { FAKE_EXTERNAL_HEALTH: 'down' });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /External verification failed/);
      assert.equal(readFileSync(join(fixture.optDir, 'server.mjs'), 'utf8'), DEFAULT_DEPLOY_SERVER);
      assert.equal(
        readFileSync(join(fixture.optDir, 'server.mjs.previous'), 'utf8'),
        DEFAULT_APP_SERVER
      );
      assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), true);
    } finally {
      stopLockHolder(fixture, 'rollback');
    }
  });

  it('fails finalize without mutating legacy state when the VM deploy lock is held', () => {
    const fixture = createFixture();
    const legacyUnit = '[Unit]\nDescription=legacy-github-relay\n';
    writeFileSync(join(fixture.systemdDir, 'github-relay.service'), legacyUnit);
    writeFileSync(join(fixture.stateDir, 'lock-before-finalize'), '1');
    try {
      const result = runDeploy(fixture);
      assert.equal(result.status, 1);
      assert.equal(
        readFileSync(join(fixture.systemdDir, 'github-relay.service'), 'utf8'),
        legacyUnit
      );
      assert.equal(existsSync(join(fixture.optDir, '.deploy-snapshot-id')), true);
    } finally {
      stopLockHolder(fixture, 'finalize');
    }
  });
});
