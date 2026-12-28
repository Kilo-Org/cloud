import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  localIdentityFiles,
  localIdentityProofs,
  resolveLocalGitHubAppIdentityVars,
  resolveLocalGitHubAppSecrets,
  resolveSharedSecret,
} from './state.js';

void test('Factory receives a private, independent identity that persists until rotated', t => {
  const parent = mkdtempSync(join(tmpdir(), 'local-factory-sts-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const directory = join(parent, 'dev-auth');
  const files = localIdentityFiles(directory);
  const path = files.factory;
  assert.equal(path, join(directory, 'factory.identity'));
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const first = readFileSync(path, 'utf8');
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(first));
  assert.ok(
    Object.values(files).every(file => file === path || readFileSync(file, 'utf8') !== first)
  );
  assert.ok(readFileSync(localIdentityFiles(directory).factory, 'utf8') === first);

  rmSync(path);
  assert.ok(readFileSync(localIdentityFiles(directory).factory, 'utf8') !== first);
  assert.ok(localIdentityProofs(directory).factory === readFileSync(path, 'utf8'));
  writeFileSync(path, 'malformed');
  assert.throws(() => localIdentityProofs(directory), /Invalid local STS proof: factory.identity/);
  chmodSync(path, 0o644);
  assert.throws(
    () => localIdentityFiles(directory),
    /Local auth file is not private: factory.identity/
  );
});

void test('resolveSharedSecret uses the env file value when the environment is unset', () => {
  assert.equal(
    resolveSharedSecret('NEXTAUTH_SECRET', { NEXTAUTH_SECRET: 'from-file' }, {}),
    'from-file'
  );
});

void test('resolveSharedSecret uses an environment value that matches the env file', () => {
  assert.equal(
    resolveSharedSecret(
      'NEXTAUTH_SECRET',
      { NEXTAUTH_SECRET: 'same' },
      { NEXTAUTH_SECRET: 'same' }
    ),
    'same'
  );
});

void test('resolveSharedSecret uses an environment value when the env file omits it', () => {
  assert.equal(
    resolveSharedSecret('NEXTAUTH_SECRET', {}, { NEXTAUTH_SECRET: 'from-env' }),
    'from-env'
  );
});

void test('resolveSharedSecret refuses a conflicting environment value without printing values', () => {
  assert.throws(
    () =>
      resolveSharedSecret(
        'NEXTAUTH_SECRET',
        { NEXTAUTH_SECRET: 'file-value-secret' },
        { NEXTAUTH_SECRET: 'env-value-secret' }
      ),
    error => {
      const message = String((error as Error).message);
      assert.match(message, /NEXTAUTH_SECRET is set in the environment and differs/);
      assert.doesNotMatch(message, /file-value-secret|env-value-secret/);
      return true;
    }
  );
});

void test('resolveLocalGitHubAppSecrets forwards non-empty secrets and converts PKCS#1 keys to PKCS#8', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pkcs1 = privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
  const escapedPkcs1 = pkcs1.replaceAll('\n', '\\n');

  const resolved = resolveLocalGitHubAppSecrets(
    {
      GITHUB_APP_PRIVATE_KEY: escapedPkcs1,
      GITHUB_APP_CLIENT_SECRET: 'client-secret-1',
      GITHUB_APP_WEBHOOK_SECRET: 'webhook-secret-1',
      GITHUB_LITE_APP_PRIVATE_KEY: '',
      GITHUB_LITE_APP_CLIENT_SECRET: '   ',
    },
    {}
  );

  assert.equal(
    resolved.GITHUB_APP_PRIVATE_KEY,
    privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  );
  assert.equal(resolved.GITHUB_APP_CLIENT_SECRET, 'client-secret-1');
  assert.equal(resolved.GITHUB_APP_WEBHOOK_SECRET, 'webhook-secret-1');
  assert.equal(resolved.GITHUB_LITE_APP_PRIVATE_KEY, undefined);
  assert.equal(resolved.GITHUB_LITE_APP_CLIENT_SECRET, undefined);
  assert.equal(resolved.GITHUB_LITE_APP_WEBHOOK_SECRET, undefined);
});

void test('resolveLocalGitHubAppSecrets accepts matching escaped file PEM and multiline env PEM', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pkcs1 = privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();

  const resolved = resolveLocalGitHubAppSecrets(
    { GITHUB_APP_PRIVATE_KEY: pkcs1.replaceAll('\n', '\\n') },
    { GITHUB_APP_PRIVATE_KEY: pkcs1 }
  );

  assert.equal(
    resolved.GITHUB_APP_PRIVATE_KEY,
    privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  );
});

void test('resolveLocalGitHubAppSecrets rejects invalid PEM without printing the secret', () => {
  assert.throws(
    () =>
      resolveLocalGitHubAppSecrets(
        { GITHUB_APP_PRIVATE_KEY: 'not-a-valid-pem-secret-payload' },
        {}
      ),
    error => {
      const message = String((error as Error).message);
      assert.match(message, /GITHUB_APP_PRIVATE_KEY is not a valid PEM private key/);
      assert.doesNotMatch(message, /not-a-valid-pem-secret-payload/);
      return true;
    }
  );
});

void test('resolveLocalGitHubAppIdentityVars forwards non-empty vars and omits empty ones', () => {
  const resolved = resolveLocalGitHubAppIdentityVars(
    {
      GITHUB_APP_ID: '9999999',
      GITHUB_APP_CLIENT_ID: 'Iv23test',
      GITHUB_APP_SLUG: 'my-dev-app',
      GITHUB_APP_BOT_USER_ID: '123456789',
      GITHUB_LITE_APP_ID: '',
      GITHUB_LITE_APP_SLUG: '   ',
    },
    {}
  );

  assert.deepEqual(resolved, {
    GITHUB_APP_ID: '9999999',
    GITHUB_APP_CLIENT_ID: 'Iv23test',
    GITHUB_APP_SLUG: 'my-dev-app',
    GITHUB_APP_BOT_USER_ID: '123456789',
  });
});
