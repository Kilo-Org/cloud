import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createFixture,
  parseCapture,
  runBash,
  tempDir,
} from '../apps/ai-gateway/scripts/dev-env.test.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const helperPath = join(repo, 'scripts', 'dev-env.sh');
const localHost = ['local', 'host'].join('');

test('read_env_value follows file precedence, skips empty values, and preserves quotes/=', () => {
  const root = tempDir('dev-env-read-root-');
  const cwd = tempDir('dev-env-read-cwd-');
  try {
    writeFileSync(
      join(cwd, '.env.development.local'),
      'REDIS_URL="https://example.test/dev?mode=sentinel&x=a=b"\nEMPTY=\nQUOTED=\'single quoted\'\n'
    );
    writeFileSync(join(cwd, '.env.local'), 'EMPTY=from-cwd-local\nREDIS_URL=from-cwd-local\n');
    writeFileSync(
      join(root, '.env.development.local'),
      'ROOT_DEV=from-root-dev\nREDIS_URL=from-root-dev\n'
    );
    writeFileSync(join(root, '.env.local'), 'ROOT_LOCAL=from-root-local\nEMPTY=from-root-local\n');

    const command = [
      'set -euo pipefail',
      `source ${JSON.stringify(helperPath)}`,
      'printf "%s|" "$(read_env_value REDIS_URL)" "$(read_env_value EMPTY)" "$(read_env_value QUOTED)" "$(read_env_value ROOT_DEV)" "$(read_env_value ROOT_LOCAL)" "$(read_env_value MISSING)"',
    ].join('\n');
    const result = runBash(command, { cwd, env: { REPO_ROOT: root } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      'https://example.test/dev?mode=sentinel&x=a=b|from-cwd-local|single quoted|from-root-dev|from-root-local||'
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('export_dev_env_defaults preserves shell > file > default precedence', () => {
  const root = tempDir('dev-env-export-root-');
  const cwd = tempDir('dev-env-export-cwd-');
  try {
    writeFileSync(
      join(cwd, '.env.local'),
      [
        'REDIS_URL=https://example.test/file-redis',
        'UPSTASH_REDIS_REST_URL=https://example.test/file-upstash',
        'UPSTASH_REDIS_REST_TOKEN=file-token',
        'APP_URL_OVERRIDE=https://example.test/file-app',
        'NEXTAUTH_URL=https://example.test/file-auth',
      ].join('\n') + '\n'
    );

    const fromFiles = runBash(
      [
        'set -euo pipefail',
        `source ${JSON.stringify(helperPath)}`,
        'export_dev_env_defaults 4321',
        'printf "%s|" "$REDIS_URL" "$UPSTASH_REDIS_REST_URL" "$UPSTASH_REDIS_REST_TOKEN" "$APP_URL_OVERRIDE" "$NEXTAUTH_URL"',
      ].join('\n'),
      { cwd, env: { REPO_ROOT: root, REDIS_URL: 'https://example.test/shell-redis' } }
    );
    assert.equal(fromFiles.status, 0, fromFiles.stderr);
    assert.equal(
      fromFiles.stdout,
      'https://example.test/shell-redis|https://example.test/file-upstash|file-token|https://example.test/file-app|https://example.test/file-auth|'
    );

    const defaultsCwd = tempDir('dev-env-export-empty-');
    try {
      const defaults = runBash(
        [
          'set -euo pipefail',
          `source ${JSON.stringify(helperPath)}`,
          'export_dev_env_defaults 4321',
          'printf "%s|" "$REDIS_URL" "$UPSTASH_REDIS_REST_URL" "$UPSTASH_REDIS_REST_TOKEN" "$APP_URL_OVERRIDE" "$NEXTAUTH_URL"',
        ].join('\n'),
        { cwd: defaultsCwd, env: { REPO_ROOT: root } }
      );
      assert.equal(defaults.status, 0, defaults.stderr);
      assert.equal(
        defaults.stdout,
        `redis://${localHost}:6379|http://${localHost}:8079|example_token|http://${localHost}:4321|http://${localHost}:4321|`
      );
    } finally {
      rmSync(defaultsCwd, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('link_env_file uses first candidate directory and never overwrites files or symlinks', () => {
  const root = tempDir('dev-env-link-root-');
  const web = tempDir('dev-env-link-web-');
  const cwd = tempDir('dev-env-link-cwd-');
  try {
    writeFileSync(join(root, '.env.local'), 'ROOT=1\n');
    writeFileSync(join(root, '.env.development.local'), 'ROOT_DEV=1\n');
    writeFileSync(join(root, '.env.custom'), 'ROOT_CUSTOM=1\n');
    writeFileSync(join(web, '.env.local'), 'WEB=1\n');
    writeFileSync(join(cwd, '.env.local'), 'EXISTING=1\n');
    const brokenTarget = join(root, 'missing.env');
    spawnSync('ln', ['-s', brokenTarget, join(cwd, '.env.development.local')]);

    const command = [
      'set -euo pipefail',
      `source ${JSON.stringify(helperPath)}`,
      `link_env_file .env.local ${JSON.stringify(web)} ${JSON.stringify(root)}`,
      `link_env_file .env.development.local ${JSON.stringify(web)} ${JSON.stringify(root)}`,
      `link_env_file .env.custom ${JSON.stringify(web)} ${JSON.stringify(root)}`,
      `link_env_file .env.missing ${JSON.stringify(web)} ${JSON.stringify(root)}`,
    ].join('\n');
    const result = runBash(command, { cwd, env: { REPO_ROOT: root } });
    assert.equal(result.status, 0, result.stderr);

    assert.equal(readFileSync(join(cwd, '.env.local'), 'utf8'), 'EXISTING=1\n');
    assert.equal(lstatSync(join(cwd, '.env.development.local')).isSymbolicLink(), true);
    assert.equal(readlinkSync(join(cwd, '.env.development.local')), brokenTarget);
    assert.equal(lstatSync(join(cwd, '.env.custom')).isSymbolicLink(), true);
    assert.equal(readlinkSync(join(cwd, '.env.custom')), join(root, '.env.custom'));
    assert.throws(() => lstatSync(join(cwd, '.env.missing')));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(web, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('scripts/dev.sh links env files and resolves repo-root fallback values', () => {
  const fixture = createFixture();
  const capture = join(fixture.dir, 'capture-web.txt');
  try {
    const result = runBash('bash ../../scripts/dev.sh', {
      cwd: join(fixture.dir, 'apps', 'web'),
      env: {
        PATH: `${fixture.bin}:${process.env.PATH}`,
        PORT: '0',
        CAPTURE_FILE: capture,
      },
    });
    assert.equal(result.status, 0, result.stderr);

    const webDir = join(fixture.dir, 'apps', 'web');
    assert.equal(lstatSync(join(webDir, '.env.development.local')).isSymbolicLink(), true);
    assert.equal(
      readlinkSync(join(webDir, '.env.development.local')),
      join(fixture.dir, '.env.development.local')
    );
    assert.equal(readFileSync(join(webDir, '.env.local'), 'utf8'), 'WEB_ONLY=1\n');

    const devPort = readFileSync(join(fixture.dir, '.dev-port'), 'utf8').trim();
    const captured = parseCapture(capture);
    assert.equal(captured.PORT, devPort);
    assert.match(captured.ARGS, new RegExp(`-p ${devPort}`));
    assert.equal(captured.REDIS_URL, 'https://example.test/root-dev-redis');
    assert.equal(captured.UPSTASH_REDIS_REST_URL, 'https://example.test/root-local-upstash');
    assert.equal(captured.UPSTASH_REDIS_REST_TOKEN, 'example_token');
    assert.equal(captured.APP_URL_OVERRIDE, 'https://example.test/root-dev-app');
    assert.equal(captured.NEXTAUTH_URL, 'https://example.test/root-dev-app');
    assert.equal(captured.NEXT_DEV_HOSTNAME, '0.0.0.0');
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});
