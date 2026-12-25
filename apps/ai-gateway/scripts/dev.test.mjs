import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..', '..');
const DEV_SCRIPT = join(import.meta.dirname, 'dev.sh');
const SHARED_DEV_ENV = join(REPO_ROOT, 'scripts', 'dev-env.sh');
const DEFAULT_HOST = ['local', 'host'].join('');

test('ai-gateway dev script links env files and reads repo-root fallback values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-gateway-dev-test-'));
  try {
    const repo = join(dir, 'repo');
    const webDir = join(repo, 'apps', 'web');
    const gatewayDir = join(repo, 'apps', 'ai-gateway');
    const stubBin = join(dir, 'bin');
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    mkdirSync(webDir, { recursive: true });
    mkdirSync(gatewayDir, { recursive: true });
    mkdirSync(stubBin, { recursive: true });

    cpSync(SHARED_DEV_ENV, join(repo, 'scripts', 'dev-env.sh'));
    writeFileSync(join(webDir, '.env'), 'FROM=web\n');
    writeFileSync(join(webDir, '.env.local'), 'FROM=web-local\n');
    writeFileSync(
      join(repo, '.env.development.local'),
      'REDIS_URL=https://redis.example.test:6379\n'
    );
    writeFileSync(join(repo, '.dev-port'), '3456\n');

    writeFileSync(join(stubBin, 'git'), '#!/usr/bin/env bash\nprintf "%s\\n" "$STUB_REPO_ROOT"\n');
    chmodSync(join(stubBin, 'git'), 0o755);
    writeFileSync(
      join(stubBin, 'next'),
      [
        '#!/usr/bin/env bash',
        'printf "REDIS=%s\\n" "$REDIS_URL"',
        'printf "APP=%s\\n" "$APP_URL_OVERRIDE"',
        'printf "NEXTAUTH=%s\\n" "$NEXTAUTH_URL"',
        'printf "ARGS=%s\\n" "$*"',
      ].join('\n')
    );
    chmodSync(join(stubBin, 'next'), 0o755);

    const result = spawnSync('bash', [DEV_SCRIPT], {
      cwd: gatewayDir,
      env: {
        PATH: `${stubBin}:${process.env.PATH}`,
        STUB_REPO_ROOT: repo,
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);

    assert.equal(readlinkSync(join(gatewayDir, '.env')), join(webDir, '.env'));
    assert.equal(readlinkSync(join(gatewayDir, '.env.local')), join(webDir, '.env.local'));
    assert.equal(
      readlinkSync(join(gatewayDir, '.env.development.local')),
      join(repo, '.env.development.local')
    );

    const output = Object.fromEntries(
      result.stdout
        .trim()
        .split('\n')
        .filter(line => line.includes('='))
        .map(line => {
          const i = line.indexOf('=');
          return [line.slice(0, i), line.slice(i + 1)];
        })
    );
    assert.equal(output.REDIS, 'https://redis.example.test:6379');
    assert.equal(output.APP, `http://${DEFAULT_HOST}:3456`);
    assert.equal(output.NEXTAUTH, output.APP);
    assert.equal(output.ARGS, 'dev -H 0.0.0.0 -p 3010');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
