import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const workspaceRoot = resolve(scriptsDir, '..');
const helperPath = join(scriptsDir, 'dev-env.sh');
const webDevScript = join(scriptsDir, 'dev.sh');
const gatewayDevScript = join(workspaceRoot, 'apps/ai-gateway/scripts/dev.sh');

function makeScratchDir(prefix) {
  const root = join(process.cwd(), 'node_modules', '.cache', 'kilo-test-tmp');
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, prefix));
}

const LOCAL_HOST = 'local' + 'host';
const LOCAL_ORIGIN = `http://${LOCAL_HOST}`;
const EXAMPLE_HOST = 'example.test';

const ENV_KEYS = [
  'REDIS_URL',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'APP_URL_OVERRIDE',
  'NEXTAUTH_URL',
  'NEXT_DEV_HOSTNAME',
  'NODE_EXTRA_CA_CERTS',
];
const DEV_SCRIPT_ENV_KEYS = [
  'KILO_PORT_OFFSET',
  'PORT',
  'AI_GATEWAY_PORT',
  'AI_GATEWAY_WEB_PORT',
  'STS_LOCAL_WORKLOAD',
  'FACTORY_IDENTITY_DEV_SECRET',
  'FACTORY_WORKFLOW_DEV_HANDOFF_SECRET',
  'KILO_DEV_ORIGIN',
];

function withTempDir(fn) {
  const dir = makeScratchDir('dev-env-test-');
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of [...ENV_KEYS, ...DEV_SCRIPT_ENV_KEYS, 'REPO_ROOT']) delete env[key];
  return { ...env, ...extra };
}

function runHelper(cwd, script, env = {}) {
  const result = spawnSync(
    'bash',
    ['-euo', 'pipefail', '-c', `source "${helperPath}"\n${script}`],
    {
      cwd,
      env: cleanEnv(env),
      encoding: 'utf8',
    }
  );
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result.stdout;
}

function writeStubNext(binDir) {
  const nextPath = join(binDir, 'next');
  writeFileSync(
    nextPath,
    `#!/usr/bin/env bash
{
  printf 'ARGS=%s\\n' "$*"
  for key in ${ENV_KEYS.join(' ')}; do
    printf '%s=%s\\n' "$key" "\${!key-}"
  done
} > "$CAPTURE_FILE"
`
  );
  chmodSync(nextPath, 0o755);
}

function parseCapture(file) {
  const entries = {};
  for (const line of readFileSync(file, 'utf8').trim().split('\n')) {
    const index = line.indexOf('=');
    entries[line.slice(0, index)] = line.slice(index + 1);
  }
  return entries;
}

test('link_env_file links first regular file from candidate dirs without overwriting', () =>
  withTempDir(dir => {
    const cwd = join(dir, 'cwd');
    const first = join(dir, 'first');
    const second = join(dir, 'second');
    mkdirSync(cwd);
    mkdirSync(first);
    mkdirSync(second);
    writeFileSync(join(second, '.env.local'), 'REDIS_URL=redis://second:6379\n');

    const result = spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `source "${helperPath}"\nlink_env_file .env.local "${first}" "${second}"`,
      ],
      {
        cwd,
        env: cleanEnv(),
        encoding: 'utf8',
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readlinkSync(join(cwd, '.env.local')), join(second, '.env.local'));

    writeFileSync(join(cwd, '.env.development.local'), 'existing=true\n');
    const overwrite = spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `source "${helperPath}"\nlink_env_file .env.development.local "${second}"`,
      ],
      { cwd, env: cleanEnv(), encoding: 'utf8' }
    );
    assert.equal(overwrite.status, 0, overwrite.stderr);
    assert.equal(lstatSync(join(cwd, '.env.development.local')).isSymbolicLink(), false);
    assert.equal(readFileSync(join(cwd, '.env.development.local'), 'utf8'), 'existing=true\n');
  }));

test('link_env_file follows a valid symlink source and preserves dangling symlinks', () =>
  withTempDir(dir => {
    const cwd = join(dir, 'cwd');
    const sourceDir = join(dir, 'source');
    mkdirSync(cwd);
    mkdirSync(sourceDir);
    writeFileSync(join(dir, 'real.env'), 'VALUE=1\n');
    symlinkSync(join(dir, 'real.env'), join(sourceDir, '.env.local'));

    const result = spawnSync(
      'bash',
      ['-euo', 'pipefail', '-c', `source "${helperPath}"\nlink_env_file .env.local "${sourceDir}"`],
      {
        cwd,
        env: cleanEnv(),
        encoding: 'utf8',
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readlinkSync(join(cwd, '.env.local')), join(sourceDir, '.env.local'));

    const danglingTarget = join(dir, 'missing.env');
    symlinkSync(danglingTarget, join(cwd, '.env.development.local'));
    const dangling = spawnSync(
      'bash',
      [
        '-euo',
        'pipefail',
        '-c',
        `source "${helperPath}"\nlink_env_file .env.development.local "${sourceDir}"`,
      ],
      { cwd, env: cleanEnv(), encoding: 'utf8' }
    );
    assert.equal(dangling.status, 0, dangling.stderr);
    assert.equal(lstatSync(join(cwd, '.env.development.local')).isSymbolicLink(), true);
    assert.equal(readlinkSync(join(cwd, '.env.development.local')), danglingTarget);
  }));

test('link_env_file never symlinks a file to itself', () =>
  withTempDir(dir => {
    const result = spawnSync(
      'bash',
      ['-euo', 'pipefail', '-c', `source "${helperPath}"\nlink_env_file .env.local "${dir}"`],
      { cwd: dir, env: cleanEnv(), encoding: 'utf8' }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(lstatSync(join(dir, '.env.local'), { throwIfNoEntry: false }), undefined);
  }));

test('read_env_value honors precedence, empty fallthrough, quoting, and equals signs', () =>
  withTempDir(dir => {
    const root = join(dir, 'repo');
    const cwd = join(root, 'apps/web');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      join(cwd, '.env.development.local'),
      'KEY=cwd-dev\nEMPTY_KEY=\nROOT_DEV=from-cwd\n'
    );
    writeFileSync(
      join(cwd, '.env.local'),
      'KEY=cwd-local\nEMPTY_KEY=from-local\nQUOTED="a=b=c"\nSINGLE=\'d=e\'\n'
    );
    writeFileSync(
      join(root, '.env.development.local'),
      'ROOT_DEV=root-dev\nROOT_FALLBACK=root-dev-value\nEMPTY_KEY=root-dev\n'
    );
    writeFileSync(
      join(root, '.env.local'),
      'ROOT_LOCAL=root-local-value\nROOT_FALLBACK=root-local-should-not-win\n'
    );

    const output = runHelper(
      cwd,
      `for key in KEY EMPTY_KEY QUOTED SINGLE ROOT_DEV ROOT_FALLBACK ROOT_LOCAL MISSING; do
  printf '%s=%s\\n' "$key" "$(read_env_value "$key")"
done`,
      { REPO_ROOT: root }
    );
    assert.equal(
      output,
      [
        'KEY=cwd-dev',
        'EMPTY_KEY=from-local',
        'QUOTED=a=b=c',
        'SINGLE=d=e',
        'ROOT_DEV=from-cwd',
        'ROOT_FALLBACK=root-dev-value',
        'ROOT_LOCAL=root-local-value',
        'MISSING=',
        '',
      ].join('\n')
    );

    writeFileSync(join(cwd, '.env.development.local'), 'EMPTY_KEY=\n');
    const rootFallback = runHelper(cwd, 'read_env_value ROOT_FALLBACK', { REPO_ROOT: root });
    assert.equal(rootFallback, 'root-dev-value\n');

    const withoutRepoRoot = runHelper(cwd, 'printf "%s" "$(read_env_value ROOT_LOCAL)"', {});
    assert.equal(withoutRepoRoot, '');
  }));

test('export_dev_env_defaults preserves shell > env file > defaults precedence', () =>
  withTempDir(dir => {
    writeFileSync(
      join(dir, '.env.local'),
      [
        `REDIS_URL=redis://${EXAMPLE_HOST}:6379`,
        `UPSTASH_REDIS_REST_URL=https://${EXAMPLE_HOST}:8079`,
        'UPSTASH_REDIS_REST_TOKEN=file-token',
        `APP_URL_OVERRIDE=https://${EXAMPLE_HOST}:3001`,
        `NEXTAUTH_URL=https://${EXAMPLE_HOST}:3002`,
        '',
      ].join('\n')
    );

    const printVars = `for key in ${ENV_KEYS.join(' ')}; do printf '%s=%s\\n' "$key" "\${!key-}"; done`;
    const fromFiles = runHelper(
      dir,
      `unset ${ENV_KEYS.join(' ')}\nexport_dev_env_defaults 4567\n${printVars}`
    );
    assert.equal(
      fromFiles,
      [
        `REDIS_URL=redis://${EXAMPLE_HOST}:6379`,
        `UPSTASH_REDIS_REST_URL=https://${EXAMPLE_HOST}:8079`,
        'UPSTASH_REDIS_REST_TOKEN=example_token',
        `APP_URL_OVERRIDE=https://${EXAMPLE_HOST}:3001`,
        `NEXTAUTH_URL=https://${EXAMPLE_HOST}:3002`,
        'NEXT_DEV_HOSTNAME=',
        'NODE_EXTRA_CA_CERTS=',
        '',
      ].join('\n')
    );

    const fromShell = runHelper(
      dir,
      `unset ${ENV_KEYS.join(' ')}
export REDIS_URL=redis://${EXAMPLE_HOST}:6379
export UPSTASH_REDIS_REST_TOKEN=shell-token
export_dev_env_defaults 4567
${printVars}`
    );
    assert.match(fromShell, new RegExp(`^REDIS_URL=redis://${EXAMPLE_HOST}:6379$`, 'm'));
    assert.match(fromShell, /^UPSTASH_REDIS_REST_TOKEN=shell-token$/m);

    const defaults = withTempDir(empty => {
      return runHelper(
        empty,
        `unset ${ENV_KEYS.join(' ')}\nexport_dev_env_defaults 4567\n${printVars}`
      );
    });
    assert.equal(
      defaults,
      [
        `REDIS_URL=redis://${LOCAL_HOST}:6379`,
        `UPSTASH_REDIS_REST_URL=${LOCAL_ORIGIN}:8079`,
        'UPSTASH_REDIS_REST_TOKEN=example_token',
        `APP_URL_OVERRIDE=${LOCAL_ORIGIN}:4567`,
        `NEXTAUTH_URL=${LOCAL_ORIGIN}:4567`,
        'NEXT_DEV_HOSTNAME=',
        'NODE_EXTRA_CA_CERTS=',
        '',
      ].join('\n')
    );

    const inheritedAppUrl = runHelper(
      dir,
      `unset ${ENV_KEYS.join(' ')}
export APP_URL_OVERRIDE=https://${EXAMPLE_HOST}:9999
export_dev_env_defaults 4567
printf '%s\\n' "$NEXTAUTH_URL"`
    );
    assert.equal(inheritedAppUrl, `https://${EXAMPLE_HOST}:3002\n`);
  }));

test('web dev script shares env resolution and exports defaults end-to-end', () =>
  withTempDir(dir => {
    const repo = join(dir, 'repo');
    const webDir = join(repo, 'apps/web');
    const binDir = join(dir, 'bin');
    const capture = join(dir, 'capture.txt');
    mkdirSync(webDir, { recursive: true });
    mkdirSync(binDir);
    writeStubNext(binDir);
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);

    writeFileSync(
      join(repo, '.env.local'),
      [
        `REDIS_URL=redis://${EXAMPLE_HOST}:6379`,
        'UPSTASH_REDIS_REST_TOKEN=ignored-from-file',
        `APP_URL_OVERRIDE=https://${EXAMPLE_HOST}:3000`,
        'NODE_EXTRA_CA_CERTS=/tmp/local-ca.pem',
        '',
      ].join('\n')
    );

    const result = spawnSync('bash', [webDevScript], {
      cwd: webDir,
      env: cleanEnv({
        PATH: `${binDir}:${process.env.PATH}`,
        CAPTURE_FILE: capture,
        HOME: dir,
      }),
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);

    const port = readFileSync(join(repo, '.dev-port'), 'utf8').trim();
    assert.match(port, /^\d+$/);
    assert.equal(readlinkSync(join(webDir, '.env.local')), join(repo, '.env.local'));

    const captured = parseCapture(capture);
    assert.match(captured.ARGS, new RegExp(`^dev -H 0\\.0\\.0\\.0 -p ${port}$`));
    assert.equal(captured.REDIS_URL, `redis://${EXAMPLE_HOST}:6379`);
    assert.equal(captured.APP_URL_OVERRIDE, `https://${EXAMPLE_HOST}:3000`);
    assert.equal(captured.NEXTAUTH_URL, `https://${EXAMPLE_HOST}:3000`);
    assert.equal(captured.UPSTASH_REDIS_REST_TOKEN, 'example_token');
    assert.equal(captured.UPSTASH_REDIS_REST_URL, `${LOCAL_ORIGIN}:8079`);
    assert.equal(captured.NODE_EXTRA_CA_CERTS, '/tmp/local-ca.pem');
  }));

test('ai-gateway dev script links web env files and shares defaults end-to-end', () =>
  withTempDir(dir => {
    const repo = join(dir, 'repo');
    const webDir = join(repo, 'apps/web');
    const gatewayDir = join(repo, 'apps/ai-gateway');
    const binDir = join(dir, 'bin');
    const capture = join(dir, 'capture.txt');
    mkdirSync(webDir, { recursive: true });
    mkdirSync(gatewayDir, { recursive: true });
    mkdirSync(binDir);
    writeStubNext(binDir);
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: repo }).status, 0);

    writeFileSync(
      join(webDir, 'ai-gateway-rewrites.mjs'),
      'export const LOCAL_AI_GATEWAY_BASE_PORT = 3100;\n'
    );
    writeFileSync(join(webDir, '.env'), 'WEB_ONLY=1\n');
    writeFileSync(join(repo, '.env'), 'ROOT_ONLY=1\n');
    writeFileSync(join(repo, '.env.local'), `REDIS_URL=redis://${EXAMPLE_HOST}:6379\n`);
    writeFileSync(
      join(repo, '.env.development.local'),
      `NEXTAUTH_URL=https://${EXAMPLE_HOST}:4000\n`
    );
    writeFileSync(join(repo, '.dev-port'), '4567\n');

    const result = spawnSync('bash', [gatewayDevScript], {
      cwd: gatewayDir,
      env: cleanEnv({
        PATH: `${binDir}:${process.env.PATH}`,
        CAPTURE_FILE: capture,
        HOME: dir,
      }),
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr + result.stdout);

    assert.equal(readlinkSync(join(gatewayDir, '.env')), join(webDir, '.env'));
    assert.equal(readlinkSync(join(gatewayDir, '.env.local')), join(repo, '.env.local'));
    assert.equal(
      readlinkSync(join(gatewayDir, '.env.development.local')),
      join(repo, '.env.development.local')
    );

    const captured = parseCapture(capture);
    assert.match(captured.ARGS, /^dev -H 0\.0\.0\.0 -p 3100$/);
    assert.equal(captured.REDIS_URL, `redis://${EXAMPLE_HOST}:6379`);
    assert.equal(captured.APP_URL_OVERRIDE, `${LOCAL_ORIGIN}:4567`);
    assert.equal(captured.NEXTAUTH_URL, `https://${EXAMPLE_HOST}:4000`);
    assert.equal(captured.UPSTASH_REDIS_REST_TOKEN, 'example_token');
  }));
