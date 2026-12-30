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
if [[ "$*" == "test /proc/123/exe -ef /usr/local/bin/caddy" ]]; then
  test -f "$VM_STATE_DIR/pinned-caddy"
elif [[ -f "$VM_STATE_DIR/fail-rollback-restore" && "$1" == "install" && "$*" == *"server.mjs.rollback"* ]]; then
  exit 1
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
  daemon-reload) ;;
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
    assert.equal(sshLines.length, 2);
    assert.match(sshLines[0], /tar -xzf/);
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
});
