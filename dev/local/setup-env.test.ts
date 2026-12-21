import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseEnv } from 'node:util';
import { bootstrapLocalEnv } from './setup-env';

function makeWorktree(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'kilo-setup-env-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  copyFileSync(
    resolve(import.meta.dirname, '../../.env.local.example'),
    join(root, '.env.local.example')
  );
  return root;
}

test('fresh setup uses local infrastructure and leaves provider integrations unset', t => {
  const root = makeWorktree(t);
  bootstrapLocalEnv(root, () => Buffer.alloc(32, 1));
  const envPath = join(root, '.env.local');
  const env = parseEnv(readFileSync(envPath, 'utf8'));

  assert.equal(statSync(envPath).mode & 0o777, 0o600);
  assert.equal(new URL(env.POSTGRES_URL ?? '').hostname, 'localhost');
  assert.equal(env.POSTGRES_SCRIPT_URL, env.POSTGRES_URL);
  assert.equal(new URL(env.REDIS_URL ?? '').hostname, 'localhost');
  assert.equal(new URL(env.UPSTASH_REDIS_REST_URL ?? '').hostname, 'localhost');
  assert.equal(env.SKIP_STRIPE_API, 'true');
  for (const name of [
    'GITHUB_CLIENT_SECRET',
    'OPENAI_API_KEY',
    'OPENROUTER_API_KEY',
    'STRIPE_SECRET_KEY',
    'MAILGUN_API_KEY',
  ]) {
    assert.ok(env[name] === '', `${name} must remain empty`);
  }
});

test('generated signing and encryption keys are distinct and stable for the same worktree seed', t => {
  const root = makeWorktree(t);
  const envPath = join(root, '.env.local');
  const boot = (seed: number) => {
    bootstrapLocalEnv(root, () => Buffer.alloc(32, seed));
    const env = parseEnv(readFileSync(envPath, 'utf8'));
    rmSync(envPath);
    return env;
  };

  const initial = boot(1);
  const repeated = boot(1);
  const other = boot(2);
  const names = [
    'NEXTAUTH_SECRET',
    'CALLBACK_TOKEN_SECRET',
    'BYOK_ENCRYPTION_KEY',
    'USER_DELETION_AUDIT_HMAC_KEY',
  ];
  assert.equal(new Set(names.map(name => initial[name])).size, names.length);
  for (const name of names) {
    assert.equal(Buffer.from(initial[name] ?? '', 'base64').length, 32);
    assert.ok(initial[name] === repeated[name], `${name} changed across runs`);
    assert.ok(initial[name] !== other[name], `${name} must differ across worktrees`);
  }
});

test('rerunning setup preserves existing local configuration without creating a seed', t => {
  const root = makeWorktree(t);
  const envPath = join(root, '.env.local');
  const existing = 'NEXTAUTH_URL=http://localhost:3333\n';
  writeFileSync(envPath, existing);

  assert.equal(
    bootstrapLocalEnv(root, () => assert.fail('read a seed for an existing file')),
    false
  );
  assert.equal(readFileSync(envPath, 'utf8'), existing);
});
