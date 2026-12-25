import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const envKeys = [
  'REDIS_URL',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'APP_URL_OVERRIDE',
  'NEXTAUTH_URL',
  'NEXT_DEV_HOSTNAME',
  'PORT',
  'KILO_PORT_OFFSET',
  'AI_GATEWAY_PORT',
  'AI_GATEWAY_WEB_PORT',
  'STS_LOCAL_WORKLOAD',
  'FACTORY_IDENTITY_DEV_SECRET',
  'FACTORY_WORKFLOW_DEV_HANDOFF_SECRET',
  'KILO_DEV_ORIGIN',
  'NODE_EXTRA_CA_CERTS',
];

function cleanEnv(overrides = {}) {
  const env = { ...process.env, ...overrides };
  for (const key of envKeys) {
    if (!(key in overrides)) delete env[key];
  }
  return env;
}

export function runBash(command, { cwd, env = {} }) {
  return spawnSync('bash', ['-c', command], {
    cwd,
    env: cleanEnv(env),
    encoding: 'utf8',
  });
}

export function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function createFixture() {
  const dir = tempDir('dev-env-fixture-');
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, 'apps', 'web'), { recursive: true });
  mkdirSync(join(dir, 'apps', 'ai-gateway', 'scripts'), { recursive: true });
  cpSync(join(repo, 'scripts', 'dev-env.sh'), join(dir, 'scripts', 'dev-env.sh'));
  cpSync(join(repo, 'scripts', 'dev.sh'), join(dir, 'scripts', 'dev.sh'));
  cpSync(
    join(repo, 'apps', 'ai-gateway', 'scripts', 'dev.sh'),
    join(dir, 'apps', 'ai-gateway', 'scripts', 'dev.sh')
  );

  const init = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);

  writeFileSync(
    join(dir, '.env.development.local'),
    [
      'REDIS_URL=https://example.test/root-dev-redis',
      'APP_URL_OVERRIDE=https://example.test/root-dev-app',
      'NEXTAUTH_URL=https://example.test/root-dev-app',
    ].join('\n') + '\n'
  );
  writeFileSync(
    join(dir, '.env.local'),
    'UPSTASH_REDIS_REST_URL=https://example.test/root-local-upstash\n'
  );
  writeFileSync(join(dir, 'apps', 'web', '.env.local'), 'WEB_ONLY=1\n');

  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const next = join(bin, 'next');
  writeFileSync(
    next,
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      '{',
      '  printf "ARGS=%s\\n" "$*"',
      '  printf "PORT=%s\\n" "${PORT:-}"',
      '  printf "REDIS_URL=%s\\n" "${REDIS_URL:-}"',
      '  printf "UPSTASH_REDIS_REST_URL=%s\\n" "${UPSTASH_REDIS_REST_URL:-}"',
      '  printf "UPSTASH_REDIS_REST_TOKEN=%s\\n" "${UPSTASH_REDIS_REST_TOKEN:-}"',
      '  printf "APP_URL_OVERRIDE=%s\\n" "${APP_URL_OVERRIDE:-}"',
      '  printf "NEXTAUTH_URL=%s\\n" "${NEXTAUTH_URL:-}"',
      '  printf "NEXT_DEV_HOSTNAME=%s\\n" "${NEXT_DEV_HOSTNAME:-}"',
      '} > "$CAPTURE_FILE"',
    ].join('\n') + '\n'
  );
  chmodSync(next, 0o755);

  return { dir, bin };
}

export function parseCapture(file) {
  return Object.fromEntries(
    readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map(line => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)];
      })
  );
}

test('apps/ai-gateway/scripts/dev.sh links web env files and reads repo-root fallback values', () => {
  const fixture = createFixture();
  const capture = join(fixture.dir, 'capture-gateway.txt');
  try {
    const result = runBash('bash scripts/dev.sh', {
      cwd: join(fixture.dir, 'apps', 'ai-gateway'),
      env: {
        PATH: `${fixture.bin}:${process.env.PATH}`,
        CAPTURE_FILE: capture,
        AI_GATEWAY_PORT: '3999',
        AI_GATEWAY_WEB_PORT: '4555',
        REDIS_URL: 'https://example.test/shell-redis',
      },
    });
    assert.equal(result.status, 0, result.stderr);

    const gatewayDir = join(fixture.dir, 'apps', 'ai-gateway');
    assert.equal(lstatSync(join(gatewayDir, '.env.local')).isSymbolicLink(), true);
    assert.equal(
      readlinkSync(join(gatewayDir, '.env.local')),
      join(fixture.dir, 'apps', 'web', '.env.local')
    );
    assert.equal(lstatSync(join(gatewayDir, '.env.development.local')).isSymbolicLink(), true);
    assert.equal(
      readlinkSync(join(gatewayDir, '.env.development.local')),
      join(fixture.dir, '.env.development.local')
    );

    const captured = parseCapture(capture);
    assert.equal(captured.ARGS, 'dev -H 0.0.0.0 -p 3999');
    assert.equal(captured.REDIS_URL, 'https://example.test/shell-redis');
    assert.equal(captured.UPSTASH_REDIS_REST_URL, 'https://example.test/root-local-upstash');
    assert.equal(captured.UPSTASH_REDIS_REST_TOKEN, 'example_token');
    assert.equal(captured.APP_URL_OVERRIDE, 'https://example.test/root-dev-app');
    assert.equal(captured.NEXTAUTH_URL, 'https://example.test/root-dev-app');
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});
