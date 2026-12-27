import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEV_ENV = join(ROOT, 'scripts/dev-env.sh');

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-env-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function linkHelper(repoRoot) {
  mkdirSync(join(repoRoot, 'scripts'), { recursive: true });
  symlinkSync(DEV_ENV, join(repoRoot, 'scripts', 'dev-env.sh'));
}

function runBash(cwd, repoRoot, script, extraEnv = {}) {
  const result = spawnSync('bash', ['-c', script], {
    cwd,
    env: { PATH: process.env.PATH, HOME: cwd, REPO_ROOT: repoRoot, ...extraEnv },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `bash exited ${result.status}: ${result.stderr}`);
  return result.stdout;
}

test('read_env_value follows canonical file precedence and strips quotes', t => {
  const root = tempDir(t);
  linkHelper(root);
  const cwd = join(root, 'apps/web');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(root, 'unused'), { recursive: true });

  writeFileSync(
    join(cwd, '.env.development.local'),
    "KEY=from-dev\nEMPTY_KEY=\nQUOTED='quoted-dev'\n"
  );
  writeFileSync(
    join(cwd, '.env.local'),
    'KEY=from-local\nEMPTY_KEY=from-local\nLOCAL_ONLY=local\nDOUBLE="double-value"\n'
  );
  writeFileSync(
    join(root, '.env.development.local'),
    'ROOT_DEV_ONLY=root-dev\nROOT_ORDER=root-dev\nEMPTY_KEY=root-dev\n'
  );
  writeFileSync(
    join(root, '.env.local'),
    'ROOT_LOCAL_ONLY=root-local\nROOT_ORDER=root-local\nexit 42\n'
  );

  const output = runBash(
    cwd,
    root,
    `set -euo pipefail
source "$REPO_ROOT/scripts/dev-env.sh"
for key in KEY EMPTY_KEY QUOTED DOUBLE LOCAL_ONLY ROOT_DEV_ONLY ROOT_LOCAL_ONLY ROOT_ORDER MISSING; do
  printf '%s=%s\\n' "$key" "$(read_env_value "$key")"
done`,
    { DEV_ENV }
  );

  assert.equal(
    output,
    [
      'KEY=from-dev',
      'EMPTY_KEY=from-local',
      'QUOTED=quoted-dev',
      'DOUBLE=double-value',
      'LOCAL_ONLY=local',
      'ROOT_DEV_ONLY=root-dev',
      'ROOT_LOCAL_ONLY=root-local',
      'ROOT_ORDER=root-dev',
      'MISSING=',
      '',
    ].join('\n')
  );
});

test('link_env_file picks the first regular candidate file and never overwrites', t => {
  const root = tempDir(t);
  linkHelper(root);
  const first = join(root, 'first');
  const second = join(root, 'second');
  const third = join(root, 'third');
  const cwd = join(root, 'cwd');
  mkdirSync(join(first, '.env'), { recursive: true });
  mkdirSync(second);
  mkdirSync(third);
  mkdirSync(cwd);

  writeFileSync(join(second, '.env'), 'FROM=second\n');
  writeFileSync(join(third, '.env'), 'FROM=third\n');
  writeFileSync(join(third, '.env.local'), 'FROM=third\n');
  writeFileSync(join(cwd, '.env.local'), 'KEEP=1\n');

  runBash(
    cwd,
    root,
    `set -euo pipefail
source "$REPO_ROOT/scripts/dev-env.sh"
link_env_file .env "$FIRST" "$SECOND" "$THIRD"
link_env_file .env.local "$FIRST" "$THIRD"
link_env_file .env.production.local "$FIRST" "$SECOND"
`,
    { FIRST: first, SECOND: second, THIRD: third }
  );

  assert.equal(readlinkSync(join(cwd, '.env')), join(second, '.env'));
  assert.equal(readFileSync(join(cwd, '.env.local'), 'utf8'), 'KEEP=1\n');
  assert.equal(statSync(join(cwd, '.env.local')).isSymbolicLink(), false);
  assert.equal(statSync(join(cwd, '.env.production.local'), { throwIfNoEntry: false }), undefined);
});

test('export_dev_env_defaults applies shell env > env files > defaults', t => {
  const root = tempDir(t);
  linkHelper(root);
  const cwd = join(root, 'apps/ai-gateway');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(
    join(root, '.env.local'),
    [
      'REDIS_URL=redis://example.test:6379',
      'UPSTASH_REDIS_REST_URL=https://example.test/upstash',
      'APP_URL_OVERRIDE=https://example.test/app',
      'NEXTAUTH_URL=https://example.test/auth',
      '',
    ].join('\n')
  );

  const script = `set -euo pipefail
source "$REPO_ROOT/scripts/dev-env.sh"
export_dev_env_defaults "$DEFAULT_PORT"
printf '%s\\n' "$REDIS_URL" "$UPSTASH_REDIS_REST_URL" "$UPSTASH_REDIS_REST_TOKEN" "$APP_URL_OVERRIDE" "$NEXTAUTH_URL"
`;

  const fromFiles = runBash(cwd, root, script, { DEFAULT_PORT: '4567' }).trim().split('\n');
  assert.deepEqual(fromFiles, [
    'redis://example.test:6379',
    'https://example.test/upstash',
    'example_token',
    'https://example.test/app',
    'https://example.test/auth',
  ]);

  const fromShell = runBash(cwd, root, script, {
    REDIS_URL: 'redis://example.test:6380',
    UPSTASH_REDIS_REST_URL: 'https://example.test/upstash-shell',
    UPSTASH_REDIS_REST_TOKEN: 'shell_token',
    APP_URL_OVERRIDE: 'https://example.test/app-shell',
    NEXTAUTH_URL: 'https://example.test/auth-shell',
    DEFAULT_PORT: '4567',
  })
    .trim()
    .split('\n');
  assert.deepEqual(fromShell, [
    'redis://example.test:6380',
    'https://example.test/upstash-shell',
    'shell_token',
    'https://example.test/app-shell',
    'https://example.test/auth-shell',
  ]);

  rmSync(join(root, '.env.local'));
  const loopback = 'localhost';
  const defaults = runBash(cwd, root, script, { DEFAULT_PORT: '4567' }).trim().split('\n');
  assert.deepEqual(defaults, [
    `redis://${loopback}:6379`,
    `http://${loopback}:8079`,
    'example_token',
    `http://${loopback}:4567`,
    `http://${loopback}:4567`,
  ]);

  const derivedNextAuth = runBash(cwd, root, script, {
    APP_URL_OVERRIDE: 'https://example.test/override',
    DEFAULT_PORT: '4567',
  })
    .trim()
    .split('\n');
  assert.equal(derivedNextAuth[3], 'https://example.test/override');
  assert.equal(derivedNextAuth[4], 'https://example.test/override');
});

test('dev scripts source the shared helper without redefining it', () => {
  for (const rel of ['scripts/dev.sh', 'apps/ai-gateway/scripts/dev.sh']) {
    const source = readFileSync(join(ROOT, rel), 'utf8');
    assert.match(
      source,
      /^\s*source "\$REPO_ROOT\/scripts\/dev-env\.sh"\s*$/m,
      `${rel} must source scripts/dev-env.sh`
    );
    assert.doesNotMatch(
      source,
      /^\s*(?:function\s+)?(?:read_env_value|link_env_file)\s*\(\)/m,
      `${rel} must not redefine read_env_value or link_env_file`
    );
  }
});

test('dev shell scripts pass bash syntax checks', () => {
  for (const file of [
    DEV_ENV,
    join(ROOT, 'scripts/dev.sh'),
    join(ROOT, 'apps/ai-gateway/scripts/dev.sh'),
  ]) {
    const result = spawnSync('bash', ['-n', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, `bash -n failed for ${file}: ${result.stderr}`);
  }
});
